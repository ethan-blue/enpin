//! Seeded property tests for the encoding classifier, strict codecs (fast paths vs `encoding_rs`),
//! UTF-16 BOM/surrogate handling, the NUL binary guard and line-ending detection.
//!
//! Design:
//! - Zero new dependencies: a xorshift64 PRNG is implemented inline and every oracle is built directly on
//!   `encoding_rs` (already a dependency), so each property is a differential check of `enpin-core`'s
//!   optimized code against an independent reference.
//! - Every random input derives from a fixed seed, so any failure reproduces byte-for-byte.
//! - Known gaps exposed by these properties are isolated at the bottom as `#[should_panic]` tests that carry
//!   the exact counterexample; each flips to failing once the gap is fixed.

use encoding_rs::{EUC_JP, EUC_KR, GB18030, GBK, EncoderResult, Encoding, BIG5, SHIFT_JIS};
use enpin_core::encoding::{
    classify_bytes, decode_strict, detect_line_ending, encode_strict, exact_round_trip, family_of,
    normalize_encoding, EncodeError, FileKind, LineEndingKind, NARROW_CJK_ORDER,
};
use enpin_core::fast_codec::{fast_encode_strict, fast_exact_round_trip};

// ---------------------------------------------------------------------------------------------------------------
// Deterministic PRNG (xorshift64).
// ---------------------------------------------------------------------------------------------------------------

const SEED: u64 = 0x5eed_c0de_1234_5678;

struct Xorshift64(u64);

impl Xorshift64 {
    fn new(seed: u64) -> Self {
        Xorshift64(seed | 1)
    }
    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next_u64() % n as u64) as usize
    }
    fn chance(&mut self, p: f64) -> bool {
        ((self.next_u64() >> 11) as f64 / (1u64 << 53) as f64) < p
    }
    fn pick<'a, T>(&mut self, items: &'a [T]) -> &'a T {
        &items[self.below(items.len())]
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Independent oracles on top of encoding_rs (no enpin-core code paths).
// ---------------------------------------------------------------------------------------------------------------

fn enc_for(norm: &str) -> Option<&'static Encoding> {
    match norm {
        "GBK" => Some(GBK),
        "GB18030" => Some(GB18030),
        "Big5" => Some(BIG5),
        "Shift_JIS" => Some(SHIFT_JIS),
        "EUC-KR" => Some(EUC_KR),
        "EUC-JP" => Some(EUC_JP),
        _ => None,
    }
}

/// Strict-GBK contract: a 2-byte lead followed by a digit byte opens a GB18030 4-byte sequence, which strict
/// GBK (CP936) rejects even though WHATWG's GBK decoder (the GB18030 decoder) would accept it.
fn contains_gb18030_four_byte(bytes: &[u8]) -> bool {
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b <= 0x80 {
            i += 1;
        } else if i + 1 < bytes.len() {
            if (0x30..=0x39).contains(&bytes[i + 1]) {
                return true;
            }
            i += 2;
        } else {
            return true;
        }
    }
    false
}

fn ref_decode_utf16(raw: &[u8], little_endian: bool) -> Option<String> {
    let body = if little_endian && raw.starts_with(&[0xFF, 0xFE]) {
        &raw[2..]
    } else if !little_endian && raw.starts_with(&[0xFE, 0xFF]) {
        &raw[2..]
    } else {
        raw
    };
    if body.len() % 2 != 0 {
        return None;
    }
    let units: Vec<u16> = body
        .chunks_exact(2)
        .map(|c| if little_endian { u16::from_le_bytes([c[0], c[1]]) } else { u16::from_be_bytes([c[0], c[1]]) })
        .collect();
    String::from_utf16(&units).ok()
}

fn ref_encode_utf16(text: &str, little_endian: bool, add_bom: bool) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len() * 2 + 2);
    if add_bom {
        out.extend_from_slice(if little_endian { &[0xFF, 0xFE] } else { &[0xFE, 0xFF] });
    }
    for u in text.encode_utf16() {
        out.extend_from_slice(&if little_endian { u.to_le_bytes() } else { u.to_be_bytes() });
    }
    out
}

/// Independent strict decode: None on any malformed input (never U+FFFD).
fn ref_decode(raw: &[u8], norm: &str) -> Option<String> {
    match norm {
        "UTF-8" => std::str::from_utf8(raw.strip_prefix(&[0xEF, 0xBB, 0xBF][..]).unwrap_or(raw)).ok().map(str::to_string),
        "UTF-16LE" => ref_decode_utf16(raw, true),
        "UTF-16BE" => ref_decode_utf16(raw, false),
        "GBK" if contains_gb18030_four_byte(raw) => None,
        _ => enc_for(norm)?.decode_without_bom_handling_and_without_replacement(raw).map(|c| c.into_owned()),
    }
}

/// Independent strict encode: None when any character is unmappable (encoding_rs never emits replacements here).
fn ref_encode(text: &str, norm: &str) -> Option<Vec<u8>> {
    match norm {
        "UTF-8" => Some(text.as_bytes().to_vec()),
        "UTF-16LE" => Some(ref_encode_utf16(text, true, false)),
        "UTF-16BE" => Some(ref_encode_utf16(text, false, false)),
        _ => {
            let enc = enc_for(norm)?;
            let mut encoder = enc.new_encoder();
            let mut out = Vec::with_capacity(text.len() * 2 + 16);
            let mut src = text;
            let mut buf = [0u8; 4096];
            loop {
                let (res, read, written) = encoder.encode_from_utf8_without_replacement(src, &mut buf, true);
                out.extend_from_slice(&buf[..written]);
                src = &src[read..];
                match res {
                    EncoderResult::InputEmpty => break,
                    EncoderResult::OutputFull => continue,
                    EncoderResult::Unmappable(_) => return None,
                }
            }
            // encoding_rs's GBK encoder falls back to 4-byte GB18030 for non-GBK scalars; strict GBK rejects that.
            if norm == "GBK" && contains_gb18030_four_byte(&out) {
                return None;
            }
            Some(out)
        }
    }
}

fn ref_round_trip(raw: &[u8], norm: &str) -> bool {
    match ref_decode(raw, norm) {
        Some(text) => ref_encode(&text, norm).is_some_and(|enc| enc == raw),
        None => false,
    }
}

fn ref_encodable(ch: char, norm: &str) -> bool {
    let s = ch.to_string();
    ref_encode(&s, norm).is_some_and(|b| ref_decode(&b, norm).is_some_and(|d| d == s))
}

fn ref_eol(text: &str) -> LineEndingKind {
    let mut crlf = false;
    let mut lf = false;
    let mut prev_cr = false;
    for ch in text.chars() {
        if ch == '\n' {
            if prev_cr {
                crlf = true;
            } else {
                lf = true;
            }
        }
        prev_cr = ch == '\r';
    }
    match (crlf, lf) {
        (false, false) => LineEndingKind::NONE,
        (true, false) => LineEndingKind::CRLF,
        (false, true) => LineEndingKind::LF,
        (true, true) => LineEndingKind::MIXED,
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

// ---------------------------------------------------------------------------------------------------------------
// Character pools, filtered per codec by the independent oracle so generated text only contains characters
// the codec encodes and decodes back to the same scalar value.
// ---------------------------------------------------------------------------------------------------------------

const ASCII_SAFE: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 \t.,:;!?()[]{}<>+-=*/#%@&|~\"'`$^_";

/// Frequent simplified and traditional characters (function words, pronouns, surnames, technical vocabulary).
const HAN: &str = concat!(
    "的一是不了在人有我他这个们中来上大为和国地到以说时要就出会可也你对生能而子那得于着下自之年过发后作里用道行所然家种事成方多经么去法学如都同现当没动面起看定天分还进好小部其些主样理心她本前开但因只从想实日军者意无力它与长把机十民第公此已工使情明性知全三又关点正业外将两高间由问很最重并物手应战向头文体政美相见被利什二等产或新己制身果加西斯月话合回特代内信表化老给世位次度门任常先海通教儿原东声提立及比员解水名真论处走义各入几口认条平系气题活尔更别打女变四总才电金何反士受且路见程影红放强即像难觉边",
    "王李张刘陈杨黄赵吴周徐孙马朱胡郭何高林罗郑梁谢宋唐许韩冯邓曹彭曾肖田董袁潘于蒋蔡余杜叶程苏魏吕丁任沈姚卢姜崔钟谭陆汪范金石廖贾夏韦付方白邹孟熊秦邱江尹薛闫段雷侯龙史陶黎贺顾毛郝龚邵万钱严覃武戴莫孔向汤常温康施文屈鲁倪庄",
    "文件数据程序代码系统网络服务器软件硬件内存磁盘目录路径配置设置选项参数变量函数返回结果编译运行调试测试错误警告信息内容格式结构类型数值大小长度宽度高度位置方向速度周期频率电压电流温度压力功率马达电机电源开关控制输入输出显示隐藏加载保存读取写入删除修改查询添加创建销毁释放分配管理用户密码账号登录退出注册邮箱地址电话号码名称标题描述备注标签颜色状态开始结束暂停继续成功失败完成进行准备执行处理转换编解码压缩加解密签名验证授权权限角色菜单按钮链接图片视频音频播放停止启动关闭打开编辑查看搜索过滤排序分组统计计算比较判断循环条件分支默认空值真假日志记录跟踪监控通知消息发送接收请求响应服务客户端主机端口协议安全证书密钥",
    "這是一個繁體中文的測試檔案內容包含常見的字與標點符號錯誤發生了請檢查配置檔案系統設定選項參數變數函式回傳結果編譯執行除錯測試警告資訊格式結構類型數值長度寬度高度位置方向速度週期頻率電壓電流溫度壓力功率馬達電機電源開關控制輸入輸出顯示隱藏載入儲存讀取寫入刪除修改查詢新增建立銷毀釋放分配管理使用者密碼帳號登入登出註冊電子郵件地址電話號碼名稱標題描述備註標籤顏色狀態開始結束暫停繼續成功失敗完成進行準備執行處理轉換編解碼壓縮簽章驗證授權權限角色選單按鈕連結圖片視訊音訊播放停止啟動關閉開啟編輯檢視搜尋篩選排序分組統計計算比較判斷迴圈條件分支預設空值真假記錄追蹤監控通知訊息傳送接收請求回應服務用戶端主機埠協定安全憑證金鑰",
    "檔案數據程式代碼系統網路伺服器軟體硬體記憶體磁碟目錄路徑配置設定選項參數變數函數回傳結果編譯執行除錯測試錯誤警告資訊內容格式結構類型數值大小長度寬度高度位置方向速度週期頻率電壓電流溫度壓力功率馬達電機電源開關控制輸入輸出顯示隱藏載入儲存讀取寫入刪除修改查詢新增建立銷毀釋放分配管理使用者密碼帳號登入登出註冊電子郵件地址電話號碼名稱標題描述備註標籤顏色狀態開始結束暫停繼續成功失敗完成進行準備執行處理轉換編解碼壓縮加解密簽章驗證授權權限角色選單按鈕連結圖片視訊音訊播放停止啟動關閉開啟編輯檢視搜尋篩選排序分組統計計算比較判斷迴圈條件分支預設空值真假記錄追蹤監控警告通知訊息傳送接收請求回應服務用戶端主機埠協定安全憑證金鑰",
);

/// Frequent Japanese kanji; kana are generated from their Unicode rows.
const KANJI_JP: &str = "日一国会人年大十二本中長出三同時政事自行社見月分議後前民生連五発間対上部東者党地合市業内相方四定今回新場金員九入選立開手米力学問高代明実円関決子動京全目表戦経通外最言氏現理調体化田当八六約主題下首意法不来作性的要用制治度務強気小七成期公持野協取都和統以機平総加山思家話世受区領多県続進正安設保改数記院女初北午指権心界支第産結百派点教報済書府活原先共得解名交資予川向際査勝面委告軍文反元重近千考判認画海参売利組知案道信策集在件団別物側任引使求所次水半品昨論計死官増係感特情投示変打男基私各始島直両朝革価式確村提運終挙果西勢減台広容必応演電歳住争談能無再位置企真流格有疑口過局少放税検藤町常校料沢裁状工建語球営空職証土与急止送援供可役構木割聞身費付施切由説転食比難防補車優夫研収断井何南石足違消境神番規術護展態導鮮備宅害配副算視条幹独警宮究育席輸訪楽起万着乗店述残想線率病農州武声質念待試族象銀域助労例衛然早張映限親額監環験追審商葉義伝働形景落欧担好退準賞訴辺造英被株頭技低毎医復仕去姿味負閣韓渡失移差衆個門写評課末守若脳極種美岡影命含福蔵量望松非撃佐核観察整段横融型白深字答夜製票況音申様財港識注呼渉達良響阪帰針専推谷古候史天階程満敗管値歌買突兵接請器士光討路悪科攻崎督授催細効図週積丸他及湾録処省旧室憲太橋歩離岸客風紙激否周師摘材登系批郎母易健黒火戸速存花春飛殺央券赤号単盟座青破編捜竹除完降超責並療従右修捕隊危採織森競拡故館振給屋介読弁根色友苦就迎走販園具左異歴辞将秋因献厳馬愛幅休維富浜父遺彼般未塁貿講邦舞林装諸夏素亡劇河遣航抗冷模雪走害輪恋矢並童格拠余伊抽欲疲君欠";

const CJK_PUNCT: &str = "。，、；：？！「」『』（）【】《》〈〉“”‘’…—·";
const EMOJI: &str = "🚀😀✅❌⚠💡🔧📦🔍🧪🎯🔥📈🧭📌🛠🧩🎬🏁🚦🧨⚡";

fn chars_from(s: &str) -> Vec<char> {
    s.chars().collect()
}

fn code_points(lo: u32, hi: u32) -> Vec<char> {
    (lo..=hi).filter_map(char::from_u32).collect()
}

/// Code units whose UTF-16 bytes contain 0x0A / 0x0D without being newlines.
fn utf16_tricky() -> Vec<char> {
    [0x0a0a, 0x0a0d, 0x0d0a, 0x0d0d, 0x4e0a, 0x4e0d, 0x0a4e, 0x0d4e, 0x0a41, 0x0d41, 0x410a, 0x410d]
        .iter()
        .filter_map(|u| char::from_u32(*u))
        .collect()
}

fn ext_b() -> Vec<char> {
    [0x20000, 0x2000b, 0x20027, 0x2a6df, 0x2b740, 0x2ceaf, 0x2ffff].iter().filter_map(|cp| char::from_u32(*cp)).collect()
}

fn pool(norm: &str, chars: &[char]) -> Vec<char> {
    chars.iter().copied().filter(|ch| ref_encodable(*ch, norm)).collect()
}

/// JIS X 0212 characters are 3 bytes in EUC-JP (0x8F lead); found deterministically by probing the oracle.
fn jis_x_0212() -> Vec<char> {
    let mut out = Vec::new();
    for cp in 0xa1..0x3000 {
        if let Some(ch) = char::from_u32(cp) {
            if let Some(b) = ref_encode(&ch.to_string(), "EUC-JP") {
                if b.len() == 3 {
                    out.push(ch);
                }
            }
        }
        if out.len() >= 6 {
            break;
        }
    }
    out
}

struct Profile {
    enc: &'static str,
    family: Option<&'static str>,
    /// Pool 0 is the script-defining pool and is drawn most often.
    pools: Vec<Vec<char>>,
    four_byte: bool,
}

fn profiles() -> Vec<Profile> {
    let han = chars_from(HAN);
    let kanji = chars_from(KANJI_JP);
    let kana = [code_points(0x3041, 0x309f), code_points(0x30a0, 0x30ff)].concat();
    let hangul = code_points(0xac00, 0xd7a3);
    let box_drawing = code_points(0x2500, 0x257f);
    let punct = chars_from(CJK_PUNCT);
    let fullwidth = code_points(0xff01, 0xff5e);
    let half_kana = code_points(0xff61, 0xff9f);
    let euro = ['€'];
    let emoji = chars_from(EMOJI);
    let ext = ext_b();
    let kanji_kana = [kanji.clone(), kana.clone(), kana.clone()].concat();
    let p = |enc, family: Option<&'static str>, pools: Vec<Vec<char>>, four_byte| Profile { enc, family, pools, four_byte };
    vec![
        p("GBK", Some("GB"), vec![pool("GBK", &han), pool("GBK", &punct), pool("GBK", &fullwidth), pool("GBK", &box_drawing), pool("GBK", &euro)], false),
        p("GB18030", Some("GB"), vec![pool("GB18030", &han), pool("GB18030", &emoji), pool("GB18030", &ext), pool("GB18030", &punct), pool("GB18030", &box_drawing)], true),
        p("Big5", Some("BIG5"), vec![pool("Big5", &han), pool("Big5", &punct), pool("Big5", &fullwidth), pool("Big5", &box_drawing)], false),
        p("Shift_JIS", Some("SJIS"), vec![pool("Shift_JIS", &kanji_kana), pool("Shift_JIS", &kana), pool("Shift_JIS", &half_kana), pool("Shift_JIS", &punct), pool("Shift_JIS", &box_drawing)], false),
        p("EUC-KR", Some("EUCKR"), vec![pool("EUC-KR", &hangul), pool("EUC-KR", &punct), pool("EUC-KR", &fullwidth), pool("EUC-KR", &box_drawing)], false),
        p("EUC-JP", Some("EUCJP"), vec![pool("EUC-JP", &kanji_kana), pool("EUC-JP", &kana), pool("EUC-JP", &punct), pool("EUC-JP", &box_drawing), pool("EUC-JP", &jis_x_0212())], false),
    ]
}

// ---------------------------------------------------------------------------------------------------------------
// Text generation.
// ---------------------------------------------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
enum EolStyle {
    Crlf,
    Lf,
    Mixed,
    None,
}

fn gen_line(rng: &mut Xorshift64, pools: &[Vec<char>], length: usize, prose: bool) -> String {
    let ascii: Vec<char> = ASCII_SAFE.chars().collect();
    let mut line = String::new();
    for _ in 0..length {
        if pools.is_empty() || rng.chance(0.45) {
            line.push(*rng.pick(&ascii));
            continue;
        }
        // Pool 0 carries most non-ASCII characters: 85% for prose-like text, 60% otherwise.
        let idx = if pools.len() == 1 || rng.chance(if prose { 0.85 } else { 0.6 }) { 0 } else { 1 + rng.below(pools.len() - 1) };
        let chars = &pools[idx];
        if !chars.is_empty() {
            line.push(*rng.pick(chars));
        }
    }
    line
}

fn gen_text(rng: &mut Xorshift64, pools: &[Vec<char>], style: EolStyle, lead_script_chars: usize, prose: bool) -> String {
    let line_count = if style == EolStyle::None { 1 } else { 1 + rng.below(6) };
    let eol = |rng: &mut Xorshift64| match style {
        EolStyle::Crlf => "\r\n",
        EolStyle::Lf => "\n",
        _ => {
            if rng.chance(0.5) {
                "\r\n"
            } else {
                "\n"
            }
        }
    };
    let mut lines = Vec::with_capacity(line_count);
    for i in 0..line_count {
        let mut line = String::new();
        if i == 0 && lead_script_chars > 0 && !pools.is_empty() && !pools[0].is_empty() {
            for _ in 0..lead_script_chars {
                line.push(*rng.pick(&pools[0]));
            }
        }
        let line_len = rng.below(30);
        line.push_str(&gen_line(rng, pools, line_len, prose));
        if rng.chance(0.1) {
            line.insert(0, '\r');
        }
        lines.push(line);
    }
    let mut text = String::new();
    for (i, line) in lines.iter().enumerate() {
        text.push_str(line);
        if i + 1 < lines.len() {
            text.push_str(eol(rng));
        }
    }
    if style != EolStyle::None && rng.chance(0.5) {
        text.push_str(eol(rng));
    }
    text
}

// ---------------------------------------------------------------------------------------------------------------
// Valid cases.
// ---------------------------------------------------------------------------------------------------------------

struct ValidCase {
    enc: &'static str,
    text: String,
    bytes: Vec<u8>,
    bom: bool,
    family: Option<&'static str>,
    strong: bool,
    four_byte: bool,
}

fn encode_case(enc: &str, text: &str, bom: bool) -> Vec<u8> {
    match enc {
        "UTF-8" => {
            let mut v = Vec::new();
            if bom {
                v.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
            }
            v.extend_from_slice(text.as_bytes());
            v
        }
        "UTF-16LE" => ref_encode_utf16(text, true, bom),
        "UTF-16BE" => ref_encode_utf16(text, false, bom),
        _ => ref_encode(text, enc).expect("generated text must be encodable"),
    }
}

fn push_case(out: &mut Vec<ValidCase>, enc: &'static str, text: String, bom: bool, family: Option<&'static str>, strong: bool, four_byte: bool) {
    let bytes = encode_case(enc, &text, bom);
    // Generation invariant: the oracle must decode the text back unchanged.
    let body = ref_decode(&bytes, enc).expect("generated bytes must decode");
    assert_eq!(body, text, "generator produced non-round-tripping {enc} text");
    out.push(ValidCase { enc, text, bytes, bom, family, strong, four_byte });
}

fn build_valid_cases(rng: &mut Xorshift64, per_profile: usize) -> Vec<ValidCase> {
    let mut out = Vec::new();
    let styles = [EolStyle::Crlf, EolStyle::Lf, EolStyle::Mixed, EolStyle::None];
    for p in profiles() {
        for i in 0..per_profile {
            let strong = i % 2 == 0;
            let text = gen_text(rng, &p.pools, styles[i % styles.len()], if strong { 12 } else { 0 }, strong);
            push_case(&mut out, p.enc, text, false, p.family, strong, p.four_byte);
        }
    }
    let unicode_pools = vec![
        pool("UTF-8", &chars_from(HAN)),
        pool("UTF-8", &code_points(0x3041, 0x30ff)),
        pool("UTF-8", &code_points(0xac00, 0xd7a3)),
        chars_from(EMOJI),
        ext_b(),
        code_points(0x2500, 0x257f),
        chars_from(CJK_PUNCT),
        code_points(0x00a0, 0x00ff),
        utf16_tricky(),
    ];
    for bom in [false, true] {
        for i in 0..per_profile {
            let text = gen_text(rng, &unicode_pools, styles[i % styles.len()], 0, false);
            push_case(&mut out, "UTF-8", text, bom, None, false, false);
        }
    }
    for (enc, _le) in [("UTF-16LE", true), ("UTF-16BE", false)] {
        let pools: Vec<Vec<char>> = unicode_pools.iter().map(|p| pool(enc, p)).collect();
        for bom in [false, true] {
            for i in 0..per_profile {
                let text = gen_text(rng, &pools, styles[i % styles.len()], 0, false);
                push_case(&mut out, enc, text, bom, None, false, false);
            }
        }
    }
    out
}

fn mutate(rng: &mut Xorshift64, src: &[u8]) -> Vec<u8> {
    let mut b = src.to_vec();
    let n = 1 + rng.below(3);
    for _ in 0..n {
        if b.is_empty() {
            break;
        }
        let at = rng.below(b.len());
        if rng.chance(0.3) {
            b.insert(at, rng.below(256) as u8);
        } else {
            b[at] = 0x80 + rng.below(128) as u8;
        }
    }
    b
}

fn text_kinds(kind: FileKind) -> bool {
    matches!(kind, FileKind::Ascii | FileKind::Utf8 | FileKind::Utf8Bom | FileKind::Utf16le | FileKind::Utf16be | FileKind::Cjk)
}

fn bom_len(v: &enpin_core::encoding::Verdict) -> usize {
    match v.kind {
        FileKind::Utf8Bom => 3,
        FileKind::Utf16le | FileKind::Utf16be => 2,
        _ => 0,
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Properties.
// ---------------------------------------------------------------------------------------------------------------

/// R1: every text verdict decodes (strictly, without U+FFFD) and re-encodes to the exact original bytes.
#[test]
fn classify_round_trip_soundness_across_codecs() {
    let mut rng = Xorshift64::new(SEED ^ 1);
    let cases = build_valid_cases(&mut rng, 24);
    let mut text_verdicts = 0;
    let mut cjk_verdicts = 0;
    let mut family_checked = 0;
    let mut four_byte_checked = 0;
    for c in &cases {
        let v = classify_bytes(&c.bytes, None, false);
        assert_eq!(v.bom, c.bom, "bom flag {} bom={} hex={}", c.enc, c.bom, hex(&c.bytes));
        if !text_kinds(v.kind) {
            continue;
        }
        let decoded = decode_strict(&c.bytes, &v.encoding).unwrap_or_else(|| panic!("decode {} hex={}", v.encoding, hex(&c.bytes)));
        assert!(!decoded.contains('\u{FFFD}'), "U+FFFD {} hex={}", c.enc, hex(&c.bytes));
        let body = &c.bytes[bom_len(&v)..];
        let re = encode_strict(&decoded, &v.encoding, false).unwrap();
        assert_eq!(re, body, "re-encode mismatch {} {} hex={}", v.encoding, c.enc, hex(&c.bytes));
        assert_eq!(ref_decode(&c.bytes, &v.encoding).as_deref(), Some(decoded.as_str()), "oracle disagrees {} hex={}", c.enc, hex(&c.bytes));
        text_verdicts += 1;
        if v.kind == FileKind::Cjk {
            assert_eq!(v.candidates.first().map(String::as_str), Some(v.encoding.as_str()), "chosen must be first {} hex={}", c.enc, hex(&c.bytes));
            assert!(NARROW_CJK_ORDER.contains(&v.encoding.as_str()), "encoding {} not a candidate", v.encoding);
            for cand in &v.candidates {
                assert!(exact_round_trip(&c.bytes, cand), "candidate {cand} not lossless {} hex={}", c.enc, hex(&c.bytes));
            }
            cjk_verdicts += 1;
            if c.strong && c.family != Some("EUCKR") {
                // EUC-KR is excluded: see KNOWN ISSUE 4 below. 4-byte GB18030 content is only representable in
                // GB18030; 2-byte-only text legitimately settles on the narrowest GB candidate (GBK).
                let has_four_byte = c.enc == "GB18030" && contains_gb18030_four_byte(&c.bytes);
                assert_eq!(
                    if has_four_byte { v.encoding.as_str() } else { family_of(&v.encoding) },
                    if has_four_byte { "GB18030" } else { c.family.unwrap() },
                    "family {} hex={} text={}",
                    v.encoding,
                    hex(&c.bytes),
                    c.text
                );
                assert!(!v.cross_family_ambiguous, "ambiguous despite strong evidence {} text={}", c.enc, c.text);
                family_checked += 1;
                if c.four_byte {
                    four_byte_checked += has_four_byte as usize;
                }
            }
        }
    }
    assert!(text_verdicts > 200, "text_verdicts={text_verdicts}");
    assert!(cjk_verdicts > 100, "cjk_verdicts={cjk_verdicts}");
    // 5 families with strong evidence (EUC-KR excluded) x 12 prose cases = 60.
    assert!(family_checked >= 60, "family_checked={family_checked}");
    assert!(four_byte_checked > 2, "four_byte_checked={four_byte_checked}");
}

/// R2: classification is a pure function of the bytes; a preferred legacy encoding only reorders candidates
/// and never yields a lossy verdict.
#[test]
fn classify_is_deterministic_and_preference_preserves_soundness() {
    let mut rng = Xorshift64::new(SEED ^ 2);
    for c in build_valid_cases(&mut rng, 6) {
        let v1 = classify_bytes(&c.bytes, None, false);
        let v2 = classify_bytes(&c.bytes, None, false);
        assert_eq!(v1, v2, "non-deterministic {} hex={}", c.enc, hex(&c.bytes));
        for pref in ["GBK", "Big5", "Shift_JIS", "EUC-KR", "EUC-JP", "GB18030"] {
            let v = classify_bytes(&c.bytes, Some(pref), false);
            if v.kind == FileKind::Cjk {
                assert!(exact_round_trip(&c.bytes, &v.encoding), "preferred {pref} produced lossy {} hex={}", v.encoding, hex(&c.bytes));
                assert_eq!(v.candidates.first().map(String::as_str), Some(v.encoding.as_str()));
            }
            assert_eq!(v.bom, c.bom);
        }
        let hinted = classify_bytes(&c.bytes, Some("GBK"), true);
        if c.enc == "UTF-8" && !c.bom && hinted.kind == FileKind::Utf8 {
            assert_eq!(ref_decode(&c.bytes, "UTF-8").as_deref(), Some(c.text.as_str()));
        }
    }
    for (alias, canonical) in [("utf8", "UTF-8"), ("UTF-8-BOM", "UTF-8"), ("cp936", "GBK"), ("gb2312", "GBK"), ("windows-31j", "Shift_JIS"), ("euckr", "EUC-KR"), ("big5", "Big5"), ("utf16le", "UTF-16LE")] {
        assert_eq!(normalize_encoding(alias).unwrap(), canonical);
    }
    assert!(normalize_encoding("utf-9").is_err());
}

/// R3: exact_round_trip (fast LUTs + reference fallback) equals the encoding_rs oracle on valid, truncated and
/// mutated byte strings; whenever the fast path answers, it answers like the oracle.
#[test]
fn exact_round_trip_matches_encoding_rs_reference() {
    let mut rng = Xorshift64::new(SEED ^ 3);
    let mut compared = 0;
    let mut positives = 0;
    let mut fast_answered = 0;
    for c in build_valid_cases(&mut rng, 8) {
        let mut variants = vec![c.bytes.clone(), mutate(&mut rng, &c.bytes), mutate(&mut rng, &c.bytes)];
        variants.push(c.bytes[..rng.below(c.bytes.len() + 1)].to_vec());
        // Large inputs take the LUT path for GBK/GB18030 too (small reads use the reference codec).
        let mut big = c.bytes.clone();
        while big.len() < 3000 {
            big.extend_from_slice(&c.bytes);
        }
        variants.push(big);
        for raw in variants {
            for norm in NARROW_CJK_ORDER {
                let expected = ref_round_trip(&raw, norm);
                assert_eq!(exact_round_trip(&raw, norm), expected, "exact_round_trip({norm}, {})", hex(&raw));
                if let Some(fast) = fast_exact_round_trip(&raw, norm) {
                    assert_eq!(fast, expected, "fast_exact_round_trip({norm}, {})", hex(&raw));
                    fast_answered += 1;
                }
                if expected {
                    positives += 1;
                }
                compared += 1;
            }
        }
    }
    assert!(compared > 2000, "compared={compared}");
    assert!(positives > 300, "positives={positives}");
    assert!(fast_answered > 1000, "fast_answered={fast_answered}");
}

/// R4: encode_strict (fast LUT encoder + strict slow path) equals the encoding_rs oracle byte for byte and
/// rejects exactly the texts the oracle cannot encode, reporting the unmappable characters with positions.
#[test]
fn encode_strict_matches_encoding_rs_reference_and_reports_unmappable() {
    let mut rng = Xorshift64::new(SEED ^ 4);
    let han = chars_from(HAN);
    let hard: Vec<char> = [chars_from(EMOJI), ext_b(), code_points(0x2500, 0x257f), chars_from(CJK_PUNCT), code_points(0x00a0, 0x00ff), vec!['\u{FFFE}', '\u{FFFE}', '\u{0378}', '\u{E000}', '€', '\u{301C}', '〜']]
        .concat();
    let pools = vec![pool("UTF-8", &han), hard];
    let mut accepted = 0;
    let mut rejected = 0;
    for i in 0..200 {
        let text = gen_text(&mut rng, &pools, [EolStyle::Crlf, EolStyle::Lf, EolStyle::None][i % 3], 0, false);
        for norm in NARROW_CJK_ORDER {
            let expected = ref_encode(&text, norm);
            match encode_strict(&text, norm, false) {
                Ok(bytes) => {
                    assert_eq!(Some(bytes), expected, "encode_strict({norm}) text={text:?}");
                    assert_eq!(decode_strict(expected.as_deref().unwrap(), norm).as_deref(), Some(text.as_str()));
                    accepted += 1;
                }
                Err(EncodeError::Unmappable(items)) => {
                    assert!(expected.is_none(), "encode_strict({norm}) rejected encodable text={text:?}");
                    assert!(!items.is_empty());
                    // Every reported character is genuinely unmappable per the oracle, with a sane position.
                    for item in &items {
                        assert!(!ref_encodable(item.ch, norm), "reported encodable U+{:04X}", item.ch as u32);
                        assert!(item.line >= 1 && item.col >= 1);
                    }
                    rejected += 1;
                }
                Err(other) => panic!("unexpected error {other}"),
            }
            if let Some(fast) = fast_encode_strict(&text, norm) {
                assert_eq!(Some(fast), expected, "fast_encode_strict({norm}) text={text:?}");
            }
        }
        // UTF-8 and UTF-16 accept every well-formed text and round-trip exactly.
        for (norm, bom) in [("UTF-8", false), ("UTF-8", true), ("UTF-16LE", true), ("UTF-16BE", true)] {
            let bytes = encode_strict(&text, norm, bom).unwrap();
            assert_eq!(decode_strict(&bytes, norm).as_deref(), Some(text.as_str()));
            assert_eq!(bytes, encode_case(norm, &text, bom));
        }
        assert!(matches!(encode_strict(&format!("{text}\0"), "GBK", false), Err(EncodeError::ContainsNul)));
    }
    assert!(accepted > 150, "accepted={accepted}");
    assert!(rejected > 400, "rejected={rejected}");
}

/// R5: a NUL anywhere forces Binary unless a UTF-16 BOM prefixes a valid body (then it is UTF-16 text).
#[test]
fn binary_guard_nul_forces_binary_unless_utf16_bom() {
    let mut rng = Xorshift64::new(SEED ^ 5);
    let mut checked = 0;
    for c in build_valid_cases(&mut rng, 8) {
        if c.bom && c.enc == "UTF-8" {
            continue; // UTF-8 BOM + NUL is KNOWN GAP 3 (isolated below).
        }
        if c.enc.starts_with("UTF-16") && c.bom {
            if c.text.chars().count() < 2 {
                continue; // FF FE 00 00 is the UTF-32LE BOM, so U+0000 cannot directly follow the BOM.
            }
            // Insert U+0000 after the first character (never inside a surrogate pair): the body stays valid.
            let at = 2 + c.text.chars().next().map_or(2, |ch| ch.len_utf16() * 2);
            let mut bytes = c.bytes[..at].to_vec();
            bytes.extend_from_slice(&[0, 0]);
            bytes.extend_from_slice(&c.bytes[at..]);
            let v = classify_bytes(&bytes, None, false);
            assert_eq!(v.kind, if c.enc == "UTF-16LE" { FileKind::Utf16le } else { FileKind::Utf16be }, "{} +U+0000 at {at}", c.enc);
            checked += 1;
            continue;
        }
        let at = rng.below(c.bytes.len().min(8192) + 1);
        let mut bytes = c.bytes[..at].to_vec();
        bytes.push(0);
        bytes.extend_from_slice(&c.bytes[at..]);
        assert_eq!(classify_bytes(&bytes, None, false).kind, FileKind::Binary, "{} NUL@{at}", c.enc);
        checked += 1;
    }
    // The NUL probe window matches TS (NUL_PROBE_LIMIT = 8192): a NUL past byte 8192 does not mark text binary.
    let mut late = vec![b'A'; 9000];
    late[8500] = 0;
    assert_eq!(classify_bytes(&late, None, false).kind, FileKind::Ascii);
    // UTF-32LE BOM (FF FE 00 00) is binary even though FF FE + U+0000 is also valid UTF-16LE.
    let u32bom = [0xFF, 0xFE, 0x00, 0x00, b'A', 0x00, b'B', 0x00];
    assert_eq!(classify_bytes(&u32bom, None, false).kind, FileKind::Binary);
    assert!(checked > 60, "checked={checked}");
}

/// R6: UTF-16 with BOM classifies as UTF-16 (including astral surrogate pairs); odd length or an unpaired
/// surrogate never does; BOM-less UTF-16 is binary (NUL bytes) or indistinguishable from ASCII by design.
#[test]
fn utf16_bom_surrogate_and_odd_length_handling() {
    let mut rng = Xorshift64::new(SEED ^ 6);
    for c in build_valid_cases(&mut rng, 6).into_iter().filter(|c| c.enc.starts_with("UTF-16")) {
        let kind = if c.enc == "UTF-16LE" { FileKind::Utf16le } else { FileKind::Utf16be };
        if c.bom {
            assert_eq!(classify_bytes(&c.bytes, None, false).kind, kind);
            if c.bytes.len() > 2 {
                let odd = &c.bytes[..c.bytes.len() - 1];
                assert_ne!(classify_bytes(odd, None, false).kind, kind, "odd length classified as {}", c.enc);
            }
            // astral = first astral character, as a UTF-16 byte offset after the BOM.
            let mut astral: Option<usize> = None;
            let mut off = 0usize;
            for ch in c.text.chars() {
                if ch.len_utf16() == 2 {
                    astral = Some(off);
                    break;
                }
                off += ch.len_utf16() * 2;
            }
            if let Some(off) = astral {
                // Remove the low surrogate that follows the first astral character.
                let at = 2 + off + 2;
                let mut broken = c.bytes[..at].to_vec();
                broken.extend_from_slice(&c.bytes[at + 2..]);
                assert_ne!(classify_bytes(&broken, None, false).kind, kind, "unpaired surrogate classified as {}", c.enc);
                assert!(decode_strict(&broken, c.enc).is_none());
            }
        } else {
            let k = classify_bytes(&c.bytes, None, false).kind;
            assert!(matches!(k, FileKind::Binary | FileKind::Ascii | FileKind::Utf8 | FileKind::Cjk | FileKind::Unknown), "BOM-less {} -> {:?}", c.enc, k);
        }
    }
    let lone = [0xFF, 0xFE, 0x3D, 0xD8, 0x2D, 0x4E];
    assert_ne!(classify_bytes(&lone, None, false).kind, FileKind::Utf16le);
    assert!(decode_strict(&lone, "UTF-16LE").is_none());
    let paired = ref_encode_utf16("🛠\u{2000B}", true, true);
    assert_eq!(classify_bytes(&paired, None, false).kind, FileKind::Utf16le);
    assert_eq!(decode_strict(&paired, "UTF-16LE").as_deref(), Some("🛠\u{2000B}"));
    assert_eq!(encode_strict("🛠\u{2000B}", "UTF-16BE", true).unwrap(), ref_encode_utf16("🛠\u{2000B}", false, true));
}

/// R7: character-aware line-ending detection equals an independent scan of the decoded text for every codec,
/// including UTF-16 code units whose bytes contain 0x0A / 0x0D without being newlines.
#[test]
fn line_ending_detection_matches_decoded_reference() {
    let mut rng = Xorshift64::new(SEED ^ 7);
    let mut tally = [0usize; 4];
    for c in build_valid_cases(&mut rng, 20) {
        let expected = ref_eol(&c.text);
        tally[match expected {
            LineEndingKind::CRLF => 0,
            LineEndingKind::LF => 1,
            LineEndingKind::MIXED => 2,
            LineEndingKind::NONE => 3,
        }] += 1;
        assert_eq!(detect_line_ending(&c.bytes, c.enc), expected, "{} text={:?}", c.enc, c.text);
        // The dominant style agrees with the kind whenever there is exactly one style.
        let dom = enpin_core::encoding::dominant_line_ending(&c.bytes, c.enc);
        match expected {
            LineEndingKind::CRLF => assert_eq!(dom, LineEndingKind::CRLF),
            LineEndingKind::LF => assert_eq!(dom, LineEndingKind::LF),
            _ => {}
        }
    }
    assert!(tally.iter().all(|n| *n > 15), "tally={tally:?}");
    // Raw byte scanning would read CRLF UTF-16 as LF (0x0D 0x00 0x0A 0x00); the character-aware scan must not.
    for (enc, bytes) in [("UTF-16LE", ref_encode_utf16("a\r\nb", true, true)), ("UTF-16BE", ref_encode_utf16("a\r\nb", false, true))] {
        assert_eq!(detect_line_ending(&bytes, enc), LineEndingKind::CRLF, "{enc}");
    }
    assert_eq!(detect_line_ending(&ref_encode_utf16("上\r\n下", true, false), "UTF-16LE"), LineEndingKind::CRLF);
    assert_eq!(detect_line_ending(&ref_encode_utf16("\u{0A0D}\u{0D0A}", true, false), "UTF-16LE"), LineEndingKind::NONE);
}

/// R8: the drop-to-gb18030 upgrade is safe because every GBK-encodable text (except U+20AC, see below) has
/// identical GB18030 bytes.
#[test]
fn gbk_bytes_are_a_subset_of_gb18030() {
    let mut rng = Xorshift64::new(SEED ^ 8);
    let gbk_pools = vec![pool("GBK", &chars_from(HAN)), pool("GBK", &chars_from(CJK_PUNCT)), pool("GBK", &code_points(0xff01, 0xff5e)), pool("GBK", &code_points(0x2500, 0x257f))];
    assert!(gbk_pools.iter().all(|p| !p.contains(&'€')));
    for _ in 0..120 {
        let text = gen_text(&mut rng, &gbk_pools, EolStyle::Lf, 3, false);
        let gbk = encode_strict(&text, "GBK", false).unwrap();
        let gb18030 = encode_strict(&text, "GB18030", false).unwrap();
        assert_eq!(gbk, gb18030, "byte compatibility {text:?}");
        assert!(exact_round_trip(&gb18030, "GBK"));
        let extra: String = (0..1 + rng.below(4)).map(|_| *rng.pick(&ext_b())).collect();
        let upgraded = format!("{text}{extra}");
        assert!(matches!(encode_strict(&upgraded, "GBK", false), Err(EncodeError::Unmappable(_))));
        let bytes = encode_strict(&upgraded, "GB18030", false).unwrap();
        assert_eq!(&bytes[..gbk.len()], &gbk[..], "GBK prefix bytes must be unchanged");
        assert_eq!(decode_strict(&bytes, "GB18030").as_deref(), Some(upgraded.as_str()));
        assert_eq!(classify_bytes(&bytes, None, false).encoding, "GB18030", "4-byte content pins GB18030");
    }
    // DOCUMENTED EXCEPTION (U+20AC, the one GBK-encodable character whose GB18030 bytes differ): encoding_rs
    // encodes it as the single byte 0x80 in GBK and as A2 E3 in GB18030, exactly like iconv-lite in the TypeScript
    // core. Both decoders map 0x80 and A2 E3 to U+20AC, so a drop-to-gb18030 rewrite changes the Euro byte but not
    // its meaning, and strict GBK rejects A2 E3 while GB18030 rejects 0x80 (both cores agree).
    assert_eq!(encode_strict("€", "GBK", false).unwrap(), vec![0x80]);
    assert_eq!(encode_strict("€", "GB18030", false).unwrap(), vec![0xA2, 0xE3]);
    assert_eq!(decode_strict(&[0x80], "GBK").as_deref(), Some("€"));
    assert_eq!(decode_strict(&[0xA2, 0xE3], "GB18030").as_deref(), Some("€"));
    assert_eq!(decode_strict(&[0x80], "GB18030").as_deref(), Some("€"));
    assert!(exact_round_trip(&[0x80], "GBK"));
    assert!(!exact_round_trip(&[0x80], "GB18030"));
    assert!(exact_round_trip(&[0xA2, 0xE3], "GB18030"));
    assert!(!exact_round_trip(&[0xA2, 0xE3], "GBK"));
}

// ---------------------------------------------------------------------------------------------------------------
// Documented gaps exposed by these properties. Each test asserts the intended behaviour and is expected to
// panic until the gap is fixed; the panic message carries the exact counterexample.
// ---------------------------------------------------------------------------------------------------------------

#[test]
#[should_panic(expected = "KNOWN GAP 3")]
fn known_gap_utf8_bom_followed_by_nul_is_not_binary() {
    // Counterexample: EF BB BF 00 41. The NUL rule says BINARY; the UTF-8 BOM branch returns Unknown instead
    // (the TypeScript core goes further and reports utf8-bom, a cross-implementation divergence).
    let v = classify_bytes(&[0xEF, 0xBB, 0xBF, 0x00, 0x41], None, false);
    assert_eq!(v.kind, FileKind::Binary, "KNOWN GAP 3: UTF-8 BOM + NUL classified as {:?}", v.kind);
}

#[test]
#[should_panic(expected = "KNOWN ISSUE 4")]
fn known_issue_euc_kr_family_scoring_is_marginal() {
    // Counterexample A: an ordinary Korean sentence; the GB reading of Hangul bytes lands on GB2312 Level-1
    // rows and scores as common hanzi. Counterexample B: 33 Hangul syllables + 20 box-drawing characters.
    let a = "이 파일을 읽어서 내용을 확인한 다음 수정해 주세요.";
    let va = classify_bytes(EUC_KR.encode(a).0.as_ref(), None, false);
    assert_eq!(va.encoding, "EUC-KR", "KNOWN ISSUE 4: Korean sentence classified as {} (ambiguous={})", va.encoding, va.cross_family_ambiguous);
    let b = "한국어 테스트입니다 안녕하세요 오늘 날씨가 좋습니다 파일을 읽고 쓰는 중입니다─│┌┐└┘├┤┬┴┼─│┌┐└┘├┤";
    let vb = classify_bytes(EUC_KR.encode(b).0.as_ref(), None, false);
    assert_eq!(vb.encoding, "EUC-KR", "KNOWN ISSUE 4: symbol-heavy Korean classified as {} (ambiguous={})", vb.encoding, vb.cross_family_ambiguous);
}
