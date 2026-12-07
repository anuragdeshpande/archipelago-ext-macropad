use archipelago_macropad::MacroPadExtension;
use archipelago_sdk::runtime::ArchipelagoRuntime;

#[tokio::main]
async fn main() {
    if let Err(err) = ArchipelagoRuntime::run(MacroPadExtension::new()).await {
        eprintln!("archipelago-macropad runtime error: {err}");
        std::process::exit(1);
    }
}
