//! Frequent-character evidence for cross-family disambiguation, shared verbatim with
//! src/encoding/common-scripts.ts so both cores decide a file's encoding family the same way.
//! COMMON_HAN is derived from the codecs at load time (GB2312 Level 1 + the Big5 common rows);
//! the other sets are hand-curated frequency lists. Kana are scored as a script, not listed here.

use std::sync::OnceLock;

pub const BIT_COMMON_HAN: u8 = 1 << 0;
pub const BIT_TOP_HAN: u8 = 1 << 1;
pub const BIT_JP_KANJI: u8 = 1 << 2;
pub const BIT_COMMON_HANGUL: u8 = 1 << 3;

/// Script class of one Unicode scalar. Exactly one of HAN / KANA / HALF_KANA / HANGUL / FFFD is set
/// for a non-ASCII, non-"other" scalar, optionally with its sub-evidence bits; `0` is ASCII or other.
pub const CLASS_HAN: u16 = 1 << 0;
pub const CLASS_COMMON_HAN: u16 = 1 << 1;
pub const CLASS_TOP_HAN: u16 = 1 << 2;
pub const CLASS_JP_KANJI: u16 = 1 << 3;
pub const CLASS_KANA: u16 = 1 << 4;
pub const CLASS_HALF_KANA: u16 = 1 << 5;
pub const CLASS_HANGUL: u16 = 1 << 6;
pub const CLASS_COMMON_HANGUL: u16 = 1 << 7;
pub const CLASS_FFFD: u16 = 1 << 8;

fn mark_range(
    table: &mut [u8; 65536],
    bit: u8,
    first_lead: u8,
    last_lead: u8,
    first_trail: u8,
    last_trail: u8,
    last_lead_trail_end: u8,
    enc: &'static encoding_rs::Encoding,
    skip_big5_gap: bool,
) {
    for lead in first_lead..=last_lead {
        let trail_end = if lead == last_lead { last_lead_trail_end } else { last_trail };
        for trail in first_trail..=trail_end {
            if skip_big5_gap && (0x80..=0xA0).contains(&trail) {
                continue;
            }
            let bytes = [lead, trail];
            if let Some(ch) = enc.decode_without_bom_handling_and_without_replacement(&bytes).and_then(|s| s.chars().next()) {
                let cp = ch as u32;
                if ch != '\u{FFFD}' && cp <= 0xFFFF {
                    table[cp as usize] |= bit;
                }
            }
        }
    }
}

fn mark_str(table: &mut [u8; 65536], bit: u8, text: &str) {
    for ch in text.chars() {
        let cp = ch as u32;
        if cp <= 0xFFFF {
            table[cp as usize] |= bit;
        }
    }
}

/// Flat 64 KiB BMP lookup table for `decide_family` (L1/L2 cache resident, ~1ns/char vs SipHash HashSet).
pub fn bmp_flags() -> &'static [u8; 65536] {
    static LUT: OnceLock<Box<[u8; 65536]>> = OnceLock::new();
    LUT.get_or_init(|| {
        let mut t = Box::new([0u8; 65536]);
        mark_range(&mut t, BIT_COMMON_HAN, 0xB0, 0xD7, 0xA1, 0xFE, 0xF9, encoding_rs::GBK, false);
        mark_range(&mut t, BIT_COMMON_HAN, 0xA4, 0xC6, 0x40, 0xFE, 0x7E, encoding_rs::BIG5, true);
        mark_str(&mut t, BIT_TOP_HAN, TOP_HAN_STR);
        mark_str(&mut t, BIT_COMMON_HANGUL, COMMON_HANGUL_STR);
        mark_str(&mut t, BIT_JP_KANJI, JP_KANJI_STR);
        t
    })
}

/// Script class of a decoded scalar, the single classification shared by the byte-level scoring tables
/// (`fast_codec::build_table`) and the text-level fallback in `decide_family`.
#[inline]
pub fn classify_scalar(c: u32, lut: &[u8; 65536]) -> u16 {
    if c < 0x80 {
        return 0;
    }
    if (0x3040..=0x30FF).contains(&c) {
        // Hiragana and full-width katakana.
        return CLASS_KANA;
    }
    if (0xFF66..=0xFF9F).contains(&c) {
        // Half-width katakana, excluding U+FF61..=U+FF65 half-width CJK punctuation.
        return CLASS_HALF_KANA;
    }
    if (0xAC00..=0xD7A3).contains(&c) {
        let mut class = CLASS_HANGUL;
        if lut[c as usize] & BIT_COMMON_HANGUL != 0 {
            class |= CLASS_COMMON_HANGUL;
        }
        return class;
    }
    if (0x3400..=0x4DBF).contains(&c) || (0x4E00..=0x9FFF).contains(&c) || (0x20000..=0x3134F).contains(&c) {
        let mut class = CLASS_HAN;
        if c <= 0xFFFF {
            let b = lut[c as usize];
            if b & BIT_COMMON_HAN != 0 {
                class |= CLASS_COMMON_HAN;
            }
            if b & BIT_TOP_HAN != 0 {
                class |= CLASS_TOP_HAN;
            }
            if b & BIT_JP_KANJI != 0 {
                class |= CLASS_JP_KANJI;
            }
        }
        return class;
    }
    if c == 0xFFFD {
        return CLASS_FFFD;
    }
    0
}

const TOP_HAN_STR: &str = "的一是不了在人有我他这个们中来上大为和国地到以说时要就出会可也你对生能而子那得于着下自之年过发后作里用道行所然家种事成方多经么去法学如都同现当没动面起看定天分还进好小部其些主样理心她本前开但因只从想实日军者意无力它与长把机十民第公此已工使情明性知全三又关点正业外将两高间由问很最重并物手应战向头文体政美相见被利什二等产或新己制身果加西斯月话合回特代内信表化老给世位次度门任常先海通教儿原东声提立及比员解水名真论处走义各入几口认条平系气题活尔更别打女变四总才电金何反士受且路见程影红放强即像难觉边王李张刘陈杨黄赵吴周徐孙马朱胡郭何高林罗郑梁谢宋唐许韩冯邓曹彭曾肖田董袁潘于蒋蔡余杜叶程苏魏吕丁任沈姚卢姜崔钟谭陆汪范金石廖贾夏韦付方白邹孟熊秦邱江尹薛闫段雷侯龙史陶黎贺顾毛郝龚邵万钱严覃武戴莫孔向汤常温康施文屈鲁倪庄文件数据程序代码系统网络服务器软件硬件内存磁盘目录路径配置设置选项参数变量函数返回结果编译运行调试测试错误警告信息内容格式结构类型数值大小长度宽度高度位置方向速度周期频率电压电流温度压力功率马达电机电源开关控制输入输出显示隐藏加载保存读取写入删除修改查询添加创建销毁释放分配管理用户密码账号登录退出注册邮箱地址电话号码名称标题描述备注标签颜色状态开始结束暂停继续成功失败完成进行准备执行处理转换编解码压缩加解密签名验证授权权限角色菜单按钮链接图片视频音频播放停止启动关闭打开编辑查看搜索过滤排序分组统计计算比较判断循环条件分支默认空值真假日志记录跟踪监控通知消息发送接收请求响应服务客户端主机端口协议安全证书密钥的一是不了在人有我他這個們中來上大為和國地到以說時要就出會可也你對生能而子那得於著下自之年過發後作裡用道行所然家種事成方多經麼去法學如都同現當沒動面起看定天分還進好小部其些主樣理心她本前開但因只從想實日軍者意無力它與長把機十民第公此已工使情明性知全三又關點正業外將兩高間由問很最重並物手應戰向頭文體政美相見被利什二等產或新己制身果加西斯月話合回特代內信表化老給世位次度門任常先海通教兒原東聲提立及比員解水名真論處走義各入幾口認條平系氣題活爾更別打女變四總才電金何反士受且路見程影紅放強即像難覺邊王李張劉陳楊黃趙吳周徐孫馬朱胡郭何高林羅鄭梁謝宋唐許韓馮鄧曹彭曾肖田董袁潘于蔣蔡余杜葉程蘇魏呂丁任沈姚盧姜崔鍾譚陸汪范金石廖賈夏韋付方白鄒孟熊秦邱江尹薛閆段雷侯龍史陶黎賀顧毛郝龔邵萬錢嚴覃武戴莫孔向湯常溫康施文屈魯倪莊檔案數據程式代碼系統網路伺服器軟體硬體記憶體磁碟目錄路徑配置設定選項參數變數函數回傳結果編譯執行除錯測試錯誤警告資訊內容格式結構類型數值大小長度寬度高度位置方向速度週期頻率電壓電流溫度壓力功率馬達電機電源開關控制輸入輸出顯示隱藏載入儲存讀取寫入刪除修改查詢新增建立銷毀釋放分配管理使用者密碼帳號登入登出註冊電子郵件地址電話號碼名稱標題描述備註標籤顏色狀態開始結束暫停繼續成功失敗完成進行準備執行處理轉換編解碼壓縮加解密簽章驗證授權權限角色選單按鈕連結圖片視訊音訊播放停止啟動關閉開啟編輯檢視搜尋篩選排序分組統計計算比較判斷迴圈條件分支預設空值真假記錄追蹤監控警告通知訊息傳送接收請求回應服務用戶端主機埠協定安全憑證金鑰";
const COMMON_HANGUL_STR: &str = "가각간갈감갑강개거건걸검것게격견결경계고곡곤골공과관광교구국군굴권그근금급기긴길까지끝나난날남납내너넣녀년노논놓누는능니다단달담답당대더데도독동되된두들등디따때라락란랄략려로루르를리마만말망매머먹메명모목몰못무문물미바박반받발백배버번벌법베본볼봄부북분불비빈사산살삼상새색생서석선설성세소속손솔송수숙순술쓰시식신실심십싱아안않알암압앙애야약양어언얼업없에여역연열엽영예오온올옴와완왕외요용우운울워원월위유은을음응의이인일임입있자작잔잖잘잡장재저적전점접정제조존종좌주준줄중즉지진질집짓차찬창채책처천철첫체초최추축출충취치친칠침카커컴코콜쿠크클키타탁탄탈태택터토통투특파판팔패퍼편평포표풍프픔필하학한할함합항해핵행허험현혈형호혹홀화확환활황회획후훈휘휴흐흔희히힘";
const JP_KANJI_STR: &str = "日一国会人年大十二本中長出三同時政事自行社見月分議後前民生連五発間対上部東者党地合市業内相方四定今回新場金員九入選立開手米力学問高代明実円関決子動京全目表戦経通外最言氏現理調体化田当八六約主題下首意法不来作性的要用制治度務強気小七成期公持野協取都和統以機平総加山思家話世受区領多県続進正安設保改数記院女初北午指権心界支第産結百派点教報済書府活原先共得解名交資予川向際査勝面委告軍文反元重近千考判認画海参売利組知案道信策集在件団別物側任引使求所次水半品昨論計死官増係感特情投示変打男基私各始島直両朝革価式確村提運終挙果西勢減台広容必応演電歳住争談能無再位置企真流格有疑口過局少放税検藤町常校料沢裁状工建語球営空職証土与急止送援供可役構木割聞身費付施切由説転食比難防補車優夫研収断井何南石足違消境神番規術護展態導鮮備宅害配副算視条幹独警宮究育席輸訪楽起万着乗店述残想線率病農州武声質念待試族象銀域助労例衛然早張映限親額監環験追審商葉義伝働形景落欧担好退準賞訴辺造英被株頭技低毎医復仕去姿味負閣韓渡失移差衆個門写評課末守若脳極種美岡影命含福蔵量望松非撃佐核観察整段横融型白深字答夜製票況音申様財港識注呼渉達良響阪帰針専推谷古候史天階程満敗管値歌買突兵接請器士光討路悪科攻崎督授催細効図週積丸他及湾録処省旧室憲太橋歩離岸客風紙激否周師摘材登系批郎母易健黒火戸速存花春飛殺央券赤号単盟座青破編捜竹除完降超責並療従右修捕隊危採織森競拡故館振給屋介読弁根色友苦就迎走販園具左異歴辞将秋因献厳馬愛幅休維富浜父遺彼般未塁貿講邦舞林装諸夏素亡劇河遣航抗冷模雪走害輪恋矢並童格拠余伊抽欲疲君欠";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_scalar_matches_the_branches_of_decide_family() {
        let lut = bmp_flags();
        assert_eq!(classify_scalar(b'A' as u32, lut), 0);
        assert_eq!(classify_scalar(0x3042, lut), CLASS_KANA);
        assert_eq!(classify_scalar(0x30A2, lut), CLASS_KANA);
        assert_eq!(classify_scalar(0xFF71, lut), CLASS_HALF_KANA);
        assert_eq!(classify_scalar(0xFF61, lut), 0, "half-width punctuation is not kana");
        assert_eq!(classify_scalar(0xAC00, lut), CLASS_HANGUL | CLASS_COMMON_HANGUL);
        assert_eq!(classify_scalar(0xD7A3, lut), CLASS_HANGUL);
        assert_eq!(classify_scalar(0xD7A4, lut), 0);
        let han = classify_scalar(0x4E00, lut);
        assert_eq!(han & CLASS_HAN, CLASS_HAN);
        assert_eq!(classify_scalar(0x3400, lut), CLASS_HAN, "Ext-A has no frequency evidence");
        assert_eq!(classify_scalar(0x20000, lut), CLASS_HAN, "SIP is beyond the BMP table");
        assert_eq!(classify_scalar(0xFFFD, lut), CLASS_FFFD);
        assert_eq!(classify_scalar(0x00E9, lut), 0);
        assert_eq!(classify_scalar(0x3000, lut), 0);
    }
}
