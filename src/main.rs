use archipelago_macropad::runtime::run_cancel_safe;
use archipelago_macropad::MacroPadExtension;

#[tokio::main]
async fn main() {
    if let Err(err) = run_cancel_safe(MacroPadExtension::new()).await {
        eprintln!("archipelago-macropad runtime error: {err}");
        std::process::exit(1);
    }
    std::process::exit(0);
}
