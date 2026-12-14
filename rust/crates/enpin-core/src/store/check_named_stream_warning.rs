//! A diagnostic can omit unknown results. Mutation guards must reject them.
use std::{fs, os::windows::{fs::MetadataExt, io::AsRawHandle}, path::Path};
use windows_sys::Win32::Storage::FileSystem::{FileStreamInfo, GetFileInformationByHandleEx, GetFinalPathNameByHandleW, FILE_ATTRIBUTE_REPARSE_POINT};

const LIST_BYTES: usize = 8 * 1024;
const MAX_ENTRIES: usize = 32;
const HEADER_BYTES: usize = 24;
const MAX_NAME_BYTES: usize = 1024;
const DATA_SUFFIX: [u16;6] = [58,36,68,65,84,65]; // :$DATA

pub(super) fn observe(file: &fs::File) -> Option<bool> {
    let mut list = [0u64; LIST_BYTES / 8];
    let size = std::mem::size_of_val(&list);
    let ok = unsafe { GetFileInformationByHandleEx(file.as_raw_handle(), FileStreamInfo,
        list.as_mut_ptr().cast(), size as u32) };
    if ok == 0 { return None; }
    parse_list(unsafe { std::slice::from_raw_parts(list.as_ptr().cast::<u8>(), size) })
}

pub(super) fn positive_on_selected_file(file: &fs::File, path: &Path) -> bool {
    observe(file) == Some(true) && fs::symlink_metadata(path).is_ok_and(|m|
        m.is_file() && m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0)
}

pub(crate) fn require_plain(file: &fs::File) -> Result<(), String> {
    match observe(file) {
        Some(false) => Ok(()),
        Some(true) => Err("[NAMED_STREAMS_REFUSED; not_applied] File has additional Windows data streams.".into()),
        None => Err("[STREAM_CHECK_FAILED; not_applied] Cannot verify the complete Windows stream list.".into()),
    }
}

/// Get the observed handle's normalized DOS path, without opening a path again.
/// An unmatched or unavailable name suppresses only the structured advisory.
pub(super) fn canonical_selected_name(file: &fs::File, selected: &Path) -> Option<String> {
    let mut out = [0_u16; 1024];
    // FILE_NAME_NORMALIZED | VOLUME_NAME_DOS are both zero.
    let len = unsafe {
        GetFinalPathNameByHandleW(file.as_raw_handle(), out.as_mut_ptr(), out.len() as u32, 0)
    } as usize;
    if len == 0 || len >= out.len() || out[len] != 0 {
        return None;
    }
    let canonical = String::from_utf16(&out[..len]).ok()?;
    let prefix = "\\\\?\\";
    let observed_dos = canonical.strip_prefix(prefix)?;
    let selected = selected.to_str()?.replace('/', "\\");
    let requested_dos = selected.strip_prefix(prefix).unwrap_or(&selected);
    let [letter, b':', b'\\', ..] = observed_dos.as_bytes() else { return None };
    if !letter.is_ascii_alphabetic() || observed_dos != requested_dos {
        return None;
    }
    Some(canonical)
}

fn parse_list(list:&[u8])->Option<bool> {
    if list.len()>LIST_BYTES{return None;}
    let mut cursor=0usize;
    let mut has_default=false;
    let mut names=Vec::<&[u8]>::new();
    for _ in 0..MAX_ENTRIES {
        let head=list.get(cursor..cursor.checked_add(HEADER_BYTES)?)?;
        let next=u32::from_le_bytes(head[0..4].try_into().ok()?) as usize;
        let n=u32::from_le_bytes(head[4..8].try_into().ok()?) as usize;
        let data=i64::from_le_bytes(head[8..16].try_into().ok()?);
        let allocated=i64::from_le_bytes(head[16..24].try_into().ok()?);
        if !(14..=MAX_NAME_BYTES).contains(&n)||n%2!=0||data<0||allocated<0{return None;}
        let start=cursor.checked_add(HEADER_BYTES)?;
        let end=start.checked_add(n)?;
        let raw=list.get(start..end)?;
        let mut name=raw.chunks_exact(2).map(|w|u16::from_le_bytes([w[0],w[1]]));
        if name.next()!=Some(58) || !name.clone().rev().take(6).eq(DATA_SUFFIX.into_iter().rev()){
            return None;
        }
        let between=n/2-7;
        if between==0 {
            if has_default{return None;}
            has_default=true;
        } else {
            // Name never escapes the parser or enters user-visible diagnostics.
            if char::decode_utf16(name.take(between)).any(|c| !matches!(c,Ok(ch) if ch!=char::from(0) && ch!=':')) || names.contains(&raw){return None;}
            names.push(raw);
        }
        if next==0 {
            if !has_default || list[end..].iter().any(|&b|b!=0){return None;}
            return Some(!names.is_empty());
        }
        if next%8!=0||next<HEADER_BYTES.checked_add(n)?{return None;}
        cursor=cursor.checked_add(next)?;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::parse_list;
    fn list(rows:&[(&str,i64)])->Vec<u8>{
        let mut out=Vec::new();
        for (i,(n,s)) in rows.iter().enumerate(){
            let names=n.encode_utf16().flat_map(u16::to_le_bytes).collect::<Vec<_>>();
            let frame=(24+names.len()).next_multiple_of(8);
            let offset=if i+1<rows.len(){frame as u32}else{0};
            out.extend_from_slice(&offset.to_le_bytes());
            out.extend_from_slice(&(names.len() as u32).to_le_bytes());
            out.extend_from_slice(&s.to_le_bytes());
            out.extend_from_slice(&s.to_le_bytes());
            out.extend_from_slice(&names);
            out.resize(out.len()+frame-24-names.len(),0);
        }
        out.resize(8192,0);
        out
    }
    #[test] fn distinguishes_no_named_data_nonempty_named_data_and_empty_named_data(){
        assert_eq!(parse_list(&list(&[("::$DATA",31)])),Some(false));
        assert_eq!(parse_list(&list(&[("::$DATA",31),(":test:$DATA",37)])),Some(true));
        assert_eq!(parse_list(&list(&[(":工艺:$DATA",0),("::$DATA",31)])),Some(true));
    }
    #[test] fn incomplete_unknown_duplicate_or_over_budget_never_confirms(){
        assert_eq!(parse_list(&list(&[(":test:$DATA",37)])),None);
        assert_eq!(parse_list(&list(&[("::$DATA",31),(":test:$EA",0)])),None);
        assert_eq!(parse_list(&list(&[("::$DATA",31),("::$DATA",31)])),None);
        assert_eq!(parse_list(&list(&[("::$DATA",31),(":test:$DATA",0),(":test:$DATA",0)])),None);
        assert_eq!(parse_list(&list(&[("::$DATA",31),(":test:$DATA",-1)])),None);
        let known=list(&[("::$DATA",31),(":test:$DATA",0)]);
        assert_eq!(parse_list(&known[..49]),None);
        let mut invalid_utf16=known.clone();
        let second=u32::from_le_bytes(known[..4].try_into().unwrap()) as usize;
        // Second record, first data-stream name code unit after the colon.
        invalid_utf16[second+26..second+28].copy_from_slice(&[0,0xd8]);
        assert_eq!(parse_list(&invalid_utf16),None);
        let mut unaligned=known;
        unaligned[..4].copy_from_slice(&37_u32.to_le_bytes());
        assert_eq!(parse_list(&unaligned),None);
        let unique=(0..33).map(|i|format!(":note-{i}:$DATA")).collect::<Vec<_>>();
        let mut rows=vec![("::$DATA",31)];
        rows.extend(unique.iter().map(|n|(n.as_str(),0)));
        assert_eq!(parse_list(&list(&rows)),None);
    }
}