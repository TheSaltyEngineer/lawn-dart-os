cask "lawn-dart-os" do
  version "1.0.0"
  sha256 "5167899eacd54820c7018956806ccbe746c191db11105b33ff8cb88532638b5a"

  url "https://github.com/TheSaltyEngineer/lawn-dart-os/releases/download/v#{version}/Lawn-Dart-OS.dmg"
  name "Lawn Dart OS"
  desc "915 MHz AFH LoRa rocket telemetry, recovery, and ground station suite"
  homepage "https://github.com/TheSaltyEngineer/lawn-dart-os"

  depends_on formula: "python@3.14"

  app "Lawn Dart OS.app"

  uninstall launchctl: "com.lawndart.os.server"

  zap trash: [
    "~/Library/LaunchAgents/com.lawndart.os.server.plist",
    "/tmp/lawndart-backend.log",
  ]
end
