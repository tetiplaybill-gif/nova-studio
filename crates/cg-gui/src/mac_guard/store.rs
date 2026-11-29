use super::Result;
use std::path::PathBuf;
pub struct Store(pub PathBuf);
impl Store {
    pub fn standard() -> Result<Store> {
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .ok_or("无法确定 macOS 用户目录")?;
        let directory = if super::system::preview_bundle() {
            "NOVA Guard Preview"
        } else {
            "NOVA Guard"
        };
        Ok(Store(
            home.join("Library/Application Support").join(directory),
        ))
    }
}
