/// The one built-in theme the app starts with. (The fork removed the
/// announcement ping and the theme store, whose base URLs used to be
/// configured here; nothing in this module points at a remote server.)
pub fn default_theme_id() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "macos"
    }
    #[cfg(not(target_os = "macos"))]
    {
        "mica"
    }
}
