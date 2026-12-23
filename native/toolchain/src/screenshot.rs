//! Native Win32 GDI window capture (`PrintWindow` + `BitBlt` fallback) with 24x24
//! `distinctColors` blank-frame heuristic and fast PNG encoding.

use anyhow::{Result, bail};
use serde_json::{Value, json};

#[cfg(not(windows))]
pub fn capture_window_png(_hwnd_val: i64, _out_path: &str, _capture_mode: &str) -> Result<Value> {
    bail!("Native screenshot requires Windows")
}

#[cfg(windows)]
pub fn capture_window_png(hwnd_val: i64, out_path: &str, capture_mode: &str) -> Result<Value> {
    use core::ffi::c_void;
    use flate2::{Compression, write::ZlibEncoder};
    use std::{fs, io::Write, path::Path, ptr};

    #[repr(C)]
    #[derive(Default, Clone, Copy)]
    struct Rect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[repr(C)]
    struct BitmapInfoHeader {
        bi_size: u32,
        bi_width: i32,
        bi_height: i32,
        bi_planes: u16,
        bi_bit_count: u16,
        bi_compression: u32,
        bi_size_image: u32,
        bi_x_pels_per_meter: i32,
        bi_y_pels_per_meter: i32,
        bi_clr_used: u32,
        bi_clr_important: u32,
    }

    #[link(name = "user32")]
    unsafe extern "system" {
        fn GetWindowRect(hwnd: *mut c_void, lp_rect: *mut Rect) -> i32;
        fn IsIconic(hwnd: *mut c_void) -> i32;
        fn IsWindowVisible(hwnd: *mut c_void) -> i32;
        fn GetDC(hwnd: *mut c_void) -> *mut c_void;
        fn ReleaseDC(hwnd: *mut c_void, hdc: *mut c_void) -> i32;
        fn PrintWindow(hwnd: *mut c_void, hdc_blt: *mut c_void, n_flags: u32) -> i32;
    }

    #[link(name = "gdi32")]
    unsafe extern "system" {
        fn CreateCompatibleDC(hdc: *mut c_void) -> *mut c_void;
        fn DeleteDC(hdc: *mut c_void) -> i32;
        fn CreateDIBSection(
            hdc: *mut c_void,
            pbmi: *const BitmapInfoHeader,
            usage: u32,
            ppv_bits: *mut *mut u8,
            h_section: *mut c_void,
            offset: u32,
        ) -> *mut c_void;
        fn SelectObject(hdc: *mut c_void, h: *mut c_void) -> *mut c_void;
        fn DeleteObject(ho: *mut c_void) -> i32;
        fn BitBlt(
            hdc: *mut c_void,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            hdc_src: *mut c_void,
            x1: i32,
            y1: i32,
            rop: u32,
        ) -> i32;
    }

    const PW_RENDERFULLCONTENT: u32 = 2;
    const SRCCOPY: u32 = 0x00CC_0020;

    let target_path = if out_path.trim().is_empty() {
        std::env::temp_dir()
            .join(format!("uia-shot-{}.png", uuid::Uuid::new_v4().simple()))
            .to_string_lossy()
            .into_owned()
    } else {
        out_path.to_owned()
    };

    if let Some(parent) = Path::new(&target_path).parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)?;
    }

    let hwnd = hwnd_val as *mut c_void;
    unsafe {
        if capture_mode == "screen" && (IsIconic(hwnd) != 0 || IsWindowVisible(hwnd) == 0) {
            bail!("screen capture requires a visible, non-minimized target window");
        }
        let mut rect = Rect::default();
        if GetWindowRect(hwnd, &mut rect) == 0 {
            bail!("Could not read target window rectangle");
        }
        let w = rect.right - rect.left;
        let h = rect.bottom - rect.top;
        if w <= 0 || h <= 0 || w > 16384 || h > 16384 {
            bail!("窗口尺寸非法 {w}x{h}；请先恢复窗口再截图");
        }

        let screen_dc = GetDC(ptr::null_mut());
        if screen_dc.is_null() {
            bail!("GetDC(NULL) failed");
        }
        let mem_dc = CreateCompatibleDC(screen_dc);
        if mem_dc.is_null() {
            ReleaseDC(ptr::null_mut(), screen_dc);
            bail!("CreateCompatibleDC failed");
        }

        let bmi = BitmapInfoHeader {
            bi_size: std::mem::size_of::<BitmapInfoHeader>() as u32,
            bi_width: w,
            bi_height: -h, // top-down DIB
            bi_planes: 1,
            bi_bit_count: 32,
            bi_compression: 0,
            bi_size_image: (w as u32) * (h as u32) * 4,
            bi_x_pels_per_meter: 0,
            bi_y_pels_per_meter: 0,
            bi_clr_used: 0,
            bi_clr_important: 0,
        };
        let mut bits_ptr: *mut u8 = ptr::null_mut();
        let dib = CreateDIBSection(mem_dc, &bmi, 0, &mut bits_ptr, ptr::null_mut(), 0);
        if dib.is_null() || bits_ptr.is_null() {
            DeleteDC(mem_dc);
            ReleaseDC(ptr::null_mut(), screen_dc);
            bail!("CreateDIBSection failed");
        }

        let old_obj = SelectObject(mem_dc, dib);
        let mut method = "print";
        let mut captured = false;
        if capture_mode != "screen" {
            captured = PrintWindow(hwnd, mem_dc, PW_RENDERFULLCONTENT) != 0;
        }
        if !captured {
            method = "screen";
            let ok = BitBlt(mem_dc, 0, 0, w, h, screen_dc, rect.left, rect.top, SRCCOPY);
            if ok == 0 {
                SelectObject(mem_dc, old_obj);
                DeleteObject(dib);
                DeleteDC(mem_dc);
                ReleaseDC(ptr::null_mut(), screen_dc);
                bail!("BitBlt screen capture failed");
            }
        }

        let wu = w as usize;
        let hu = h as usize;
        let bgra = std::slice::from_raw_parts(bits_ptr, wu * hu * 4);

        // 24x24 grid distinctColors early-exit check matching ui-drive-batch.ps1
        let mut seen: Vec<u32> = Vec::with_capacity(4);
        'grid: for gx in 0..24usize {
            let px = if wu > 1 { ((wu - 1) * gx) / 23 } else { 0 };
            for gy in 0..24usize {
                let py = if hu > 1 { ((hu - 1) * gy) / 23 } else { 0 };
                let idx = (py * wu + px) * 4;
                let color = u32::from_le_bytes([bgra[idx], bgra[idx + 1], bgra[idx + 2], 0xFF]);
                if !seen.contains(&color) {
                    seen.push(color);
                    if seen.len() > 2 {
                        break 'grid;
                    }
                }
            }
        }
        let distinct_colors = seen.len();

        // Encode top-down BGRA directly into filter-0 RGB (24-bit opaque) PNG scanlines
        // Using RGB colorType=2 cuts uncompressed byte volume by 25% vs RGBA and matches opaque window capture.
        let row_bytes = 1 + wu * 3;
        let mut raw_scanlines = Vec::with_capacity(row_bytes * hu);
        for y in 0..hu {
            raw_scanlines.push(0u8); // filter 0
            let row_src = &bgra[y * wu * 4..(y + 1) * wu * 4];
            for px in row_src.chunks_exact(4) {
                raw_scanlines.push(px[2]); // R
                raw_scanlines.push(px[1]); // G
                raw_scanlines.push(px[0]); // B
            }
        }

        SelectObject(mem_dc, old_obj);
        DeleteObject(dib);
        DeleteDC(mem_dc);
        ReleaseDC(ptr::null_mut(), screen_dc);

        let mut encoder = ZlibEncoder::new(Vec::with_capacity(raw_scanlines.len() / 4), Compression::fast());
        encoder.write_all(&raw_scanlines)?;
        let idat_data = encoder.finish()?;

        let mut png = Vec::with_capacity(64 + idat_data.len());
        png.extend_from_slice(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);

        let mut ihdr = [0u8; 13];
        ihdr[0..4].copy_from_slice(&(w as u32).to_be_bytes());
        ihdr[4..8].copy_from_slice(&(h as u32).to_be_bytes());
        ihdr[8] = 8; // bit depth
        ihdr[9] = 2; // RGB
        write_png_chunk(&mut png, b"IHDR", &ihdr);
        write_png_chunk(&mut png, b"IDAT", &idat_data);
        write_png_chunk(&mut png, b"IEND", &[]);

        fs::write(&target_path, &png)?;

        Ok(json!({
            "ok": true,
            "action": "shot",
            "path": target_path,
            "w": w,
            "h": h,
            "captureMethod": method,
            "distinctColors": distinct_colors,
            "windowHandle": hwnd_val,
            "rect": { "x": rect.left, "y": rect.top, "w": w, "h": h },
            "coordinateSpace": "window",
            "physicalPixels": true,
        }))
    }
}

#[cfg(windows)]
fn write_png_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(chunk_type);
    out.extend_from_slice(data);
    let mut hasher = crc32fast::Hasher::new();
    hasher.update(chunk_type);
    hasher.update(data);
    out.extend_from_slice(&hasher.finalize().to_be_bytes());
}
