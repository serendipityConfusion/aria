use base64::{engine::general_purpose::STANDARD, Engine};
use quick_xml::{events::Event, Reader, XmlVersion};
use std::{io::Write, path::Path};

const INVALID: &str = "无效的图表文件";
const SAVE_FAILED: &str = "未能保存图表";

// Only static vector primitives produced by the diagram renderer are portable.
// In particular, never save a document with script, HTML, a stylesheet or links.
fn valid_svg(data: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(data) else {
        return false;
    };
    let mut reader = Reader::from_str(text);
    let mut depth = 0usize;
    let mut root = false;
    loop {
        let Ok(event) = reader.read_event() else {
            return false;
        };
        match &event {
            Event::Start(tag) | Event::Empty(tag) => {
                let name = tag.name();
                let name = name.as_ref();
                if depth == 0 {
                    if root || name != "svg" {
                        return false;
                    }
                    root = true;
                } else if !matches!(
                    name,
                    "g" | "path"
                        | "rect"
                        | "polygon"
                        | "polyline"
                        | "line"
                        | "circle"
                        | "ellipse"
                        | "text"
                        | "tspan"
                        | "title"
                        | "desc"
                        | "defs"
                        | "marker"
                        | "clipPath"
                        | "linearGradient"
                        | "radialGradient"
                        | "stop"
                        | "pattern"
                        | "mask"
                        | "symbol"
                        | "svg"
                ) {
                    return false;
                }
                let mut namespace = false;
                for attr in tag.attributes() {
                    let Ok(attr) = attr else { return false };
                    let key = attr.key.as_ref();
                    let Ok(value) = attr.normalized_value(XmlVersion::Implicit1_0) else {
                        return false;
                    };
                    if key == "xmlns" {
                        if value != "http://www.w3.org/2000/svg" {
                            return false;
                        }
                        namespace = true;
                        continue;
                    }
                    let key = key.to_ascii_lowercase();
                    if key.contains(':')
                        || key.starts_with("on")
                        || matches!(key.as_str(), "style" | "href" | "src")
                    {
                        return false;
                    }
                    let value = value.to_ascii_lowercase();
                    if value.contains('\\') || value.contains("/*") || value.contains("@import") {
                        return false;
                    }
                    if value.contains("url(") {
                        let Some(fragment) =
                            value.strip_prefix("url(").and_then(|s| s.strip_suffix(')'))
                        else {
                            return false;
                        };
                        let fragment = fragment.trim_matches(['\'', '"']);
                        if !fragment.starts_with('#')
                            || !fragment[1..]
                                .chars()
                                .all(|c| c.is_ascii_alphanumeric() || "-_:.".contains(c))
                        {
                            return false;
                        }
                    }
                }
                if depth == 0 && !namespace {
                    return false;
                }
                if matches!(event, Event::Start(_)) {
                    depth += 1;
                }
            }
            Event::End(_) if depth > 0 => depth -= 1,
            Event::Text(_) | Event::GeneralRef(_) if depth > 0 => (),
            Event::Eof => return root && depth == 0,
            _ => return false,
        }
    }
}

fn valid_png(bytes: &[u8]) -> bool {
    if bytes.len() < 45
        || !bytes.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR")
        || !bytes.ends_with(b"\0\0\0\0IEND\xaeB\x60\x82")
    {
        return false;
    }
    let width = u32::from_be_bytes(bytes[16..20].try_into().unwrap());
    let height = u32::from_be_bytes(bytes[20..24].try_into().unwrap());
    (1..=4096).contains(&width) && (1..=4096).contains(&height)
}

pub(crate) fn decode(format: &str, data: &str) -> Result<Vec<u8>, &'static str> {
    let limit: usize = match format {
        "svg" => 4 * 1024 * 1024,
        "png" => 32 * 1024 * 1024,
        _ => return Err(INVALID),
    };
    if data.len() > limit.div_ceil(3) * 4 {
        return Err(INVALID);
    }
    let content = STANDARD.decode(data).map_err(|_| INVALID)?;
    let validate = if format == "svg" {
        valid_svg
    } else {
        valid_png
    };
    if content.len() > limit || !validate(&content) {
        return Err(INVALID);
    }
    Ok(content)
}

fn write_image(path: &Path, format: &str, content: &[u8]) -> Result<(), &'static str> {
    if !path
        .extension()
        .and_then(|v| v.to_str())
        .is_some_and(|v| v.eq_ignore_ascii_case(format))
    {
        return Err("请保留图表文件的扩展名");
    }
    let mut file = tempfile::NamedTempFile::new_in(path.parent().ok_or(SAVE_FAILED)?)
        .map_err(|_| SAVE_FAILED)?;
    file.write_all(content).map_err(|_| SAVE_FAILED)?;
    file.persist(path).map_err(|_| SAVE_FAILED)?;
    Ok(())
}

#[tauri::command]
pub async fn save_diagram(
    webview: tauri::Webview,
    format: String,
    data: String,
) -> Result<bool, &'static str> {
    if webview.label() != "chat" {
        return Err(INVALID);
    }
    let content = decode(&format, &data)?;
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_parent(&webview.window())
        .set_title("保存 Mermaid 图表")
        .set_file_name(format!("Aria-Mermaid.{format}"))
        .add_filter(format.to_ascii_uppercase(), &[&format])
        .save_file()
        .await
    else {
        return Ok(false);
    };
    write_image(file.path(), &format, &content)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn static_svg_only() {
        let diagram =
            |body: &str| format!(r#"<svg xmlns="http://www.w3.org/2000/svg">{body}</svg>"#);
        let sample =
            diagram(r#"<g><text>项目 &amp; 进度</text><path marker-end="url(#arrow)"/></g>"#);
        let data = STANDARD.encode(&sample);
        assert_eq!(decode("svg", &data).unwrap(), sample.as_bytes());
        assert!(decode("png", &data).is_err());
        assert!(decode("html", &data).is_err());
        for invalid in [
            "<script/>",
            "<foreignObject/>",
            "<image/>",
            "<style/>",
            r#"<g onload="x"/>"#,
            r#"<g style="fill:red"/>"#,
            r#"<g fill="url(https://example.org)"/>"#,
            r#"<g fill="u&#114;l(//example.org)"/>"#,
            r#"<g xmlns="other"/>"#,
            "<g>",
        ] {
            assert!(!valid_svg(diagram(invalid).as_bytes()), "{invalid}");
        }
        assert!(!valid_svg(format!("<?xml-stylesheet?>{sample}").as_bytes()));
        assert!(!valid_svg(format!("{sample}{sample}").as_bytes()));
    }

    #[test]
    fn format_and_save_destination() {
        let data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
        let bytes = decode("png", data).unwrap();
        assert!(decode("svg", data).is_err());
        assert!(!valid_png(&bytes[..24]));
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("图表.PNG");
        write_image(&path, "png", &bytes).unwrap();
        assert!(write_image(&path, "svg", b"other").is_err());
        assert_eq!(std::fs::read(path).unwrap(), bytes);
    }
}
