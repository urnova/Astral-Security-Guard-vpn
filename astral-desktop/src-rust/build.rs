fn main() {
    #[cfg(target_os = "windows")]
    {
        let mut res = winres::WindowsResource::new();
        let icon_path = std::path::Path::new("../public/icon.ico");
        if icon_path.exists() {
            res.set_icon("../public/icon.ico");
        }
        res.set("ProductName", "Vanguard Core");
        res.set("CompanyName", "Astral");
        res.set("FileDescription", "Vanguard Core — Sécurité, Maintenance, Gaming, VPN & Vault");
        res.set("LegalCopyright", "© Astral Technologie");
        res.set("InternalName", "vanguard-core");
        if let Err(e) = res.compile() {
            println!("cargo:warning=winres skipped: {e}");
        }
    }
}
