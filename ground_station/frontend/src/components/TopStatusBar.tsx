import React from "react";
import {
  Activity,
  AlertTriangle,
  Battery,
  Cpu,
  HardDrive,
  Moon,
  Radio,
  RefreshCw,
  Rocket,
  Sun,
  Terminal,
} from "lucide-react";
import type { SystemStatus } from "../types";

export type StandbyOverrideMode = "auto" | "keep_on" | "standby";
export type DashboardTab = "live" | "flash" | "dev";

interface TopStatusBarProps {
  status: SystemStatus;
  wsConnected: boolean;
  packetRateHz: number;
  vbat: number | null;
  activeTab: DashboardTab;
  onTabChange: (tab: DashboardTab) => void;
  onSelectRxPort: (device: string | null) => void;
  onScanPorts: () => void;
  scanning: boolean;
  standbyMode: StandbyOverrideMode;
  onStandbyModeChange: (mode: StandbyOverrideMode) => void;
  standbyBusy: boolean;
  theme: "xp" | "dark";
  onToggleTheme: () => void;
}

export const TopStatusBar: React.FC<TopStatusBarProps> = ({
  status,
  wsConnected,
  packetRateHz,
  vbat,
  activeTab,
  onTabChange,
  onSelectRxPort,
  onScanPorts,
  scanning,
  standbyMode,
  onStandbyModeChange,
  standbyBusy,
  theme,
  onToggleTheme,
}) => {
  const vbatColor =
    vbat === null
      ? "text-slate-400 border-slate-700 bg-slate-900/70"
      : vbat >= 3.7
        ? "text-emerald-400 border-emerald-500/30 bg-emerald-500/10"
        : vbat >= 3.4
          ? "text-amber-400 border-amber-500/30 bg-amber-500/10"
          : "text-rose-400 border-rose-500/40 bg-rose-500/15";

  return (
    <header className="border-b border-slate-800 bg-[#0E1422] px-4 py-2.5">
      <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-3">
        {/* Brand + Mode Tabs */}
        <div className="flex items-center gap-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-cyan-500/40 bg-cyan-500/10 text-cyan-400">
              <Rocket className="h-4 w-4" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="font-mono text-sm font-bold tracking-widest text-slate-100">
                  LAWN DART OS
                </h1>
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[10px] font-medium ${
                    wsConnected
                      ? "bg-emerald-500/15 text-emerald-400"
                      : "bg-rose-500/15 text-rose-400"
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      wsConnected ? "animate-pulse bg-emerald-400" : "bg-rose-400"
                    }`}
                  />
                  {wsConnected ? "WS LIVE" : "WS OFFLINE"}
                </span>
              </div>
              <p className="font-mono text-[10px] text-slate-500">
                915 MHz LORA TELEMETRY &amp; QSPI RECOVERY
              </p>
            </div>
          </div>

          <nav
            aria-label="Primary sections"
            className="flex items-center rounded-lg border border-slate-800 bg-[#0B0F19] p-0.5"
          >
            <button
              type="button"
              onClick={() => onTabChange("live")}
              aria-current={activeTab === "live" ? "page" : undefined}
              className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 font-mono text-xs font-medium transition ${
                activeTab === "live"
                  ? "bg-cyan-500/15 text-cyan-300"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              <Activity className="h-3.5 w-3.5" />
              LIVE TELEMETRY
            </button>
            <button
              type="button"
              onClick={() => onTabChange("flash")}
              aria-current={activeTab === "flash" ? "page" : undefined}
              className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 font-mono text-xs font-medium transition ${
                activeTab === "flash"
                  ? "bg-cyan-500/15 text-cyan-300"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              <HardDrive className="h-3.5 w-3.5" />
              FLASH &amp; LOGS
            </button>
            <button
              type="button"
              onClick={() => onTabChange("dev")}
              aria-current={activeTab === "dev" ? "page" : undefined}
              className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 font-mono text-xs font-medium transition ${
                activeTab === "dev"
                  ? "bg-cyan-500/15 text-cyan-300"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              <Terminal className="h-3.5 w-3.5" />
              DEVELOPER
            </button>
          </nav>
        </div>

        {/* Telemetry Status Pills & Port Controls */}
        <div className="flex flex-wrap items-center gap-2">
          {/* Ground Stations Fleet Badges + RX Selector */}
          {status.ground_stations.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              {status.ground_stations.map((gs) => (
                <span
                  key={gs.station_id}
                  title={`${gs.name} (${gs.device}) — ${gs.packet_count} pkts`}
                  className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 font-mono text-[10px] font-semibold text-emerald-300"
                >
                  <Radio className="h-3 w-3" />
                  {gs.name}
                </span>
              ))}
            </div>
          )}
          <div className="flex items-center gap-1.5 rounded-lg border border-slate-800 bg-[#0B0F19] px-2.5 py-1">
            <Radio
              className={`h-3.5 w-3.5 ${
                status.rx_connected ? "text-emerald-400" : "text-slate-500"
              }`}
            />
            <span className="font-mono text-[11px] text-slate-400">RX:</span>
            <select
              aria-label="Ground RX Serial Port"
              value={status.rx_port ?? ""}
              onChange={(e) =>
                onSelectRxPort(e.target.value === "" ? null : e.target.value)
              }
              className="bg-transparent font-mono text-xs text-slate-200 focus:outline-none"
            >
              <option value="" className="bg-slate-900">
                {status.rx_connected ? "Disconnect" : "Auto / None"}
              </option>
              {status.rx_port?.startsWith("BLE:") && (
                <option value={status.rx_port} className="bg-slate-900">
                  {status.rx_port}
                </option>
              )}
              {status.available_ports.map((p) => (
                <option key={p.device} value={p.device} className="bg-slate-900">
                  {p.name ? `${p.name} ` : ""}
                  ({p.device.replace("/dev/", "")}) [{p.role}]
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={onScanPorts}
              disabled={scanning}
              title="Rescan USB Serial Ports"
              aria-label="Rescan USB Serial Ports"
              className="rounded p-1 text-slate-400 transition hover:bg-slate-800 hover:text-slate-200 disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3 w-3 ${scanning ? "animate-spin" : ""}`}
              />
            </button>
          </div>

          {/* TX Direct-USB Status */}
          <div
            className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1 font-mono text-xs ${
              status.tx_connected
                ? "border-cyan-500/30 bg-cyan-500/10 text-cyan-300"
                : "border-slate-800 bg-[#0B0F19] text-slate-500"
            }`}
          >
            <Cpu className="h-3.5 w-3.5" />
            <span>
              TX USB:{" "}
              {status.tx_connected && status.tx_port
                ? status.tx_name || status.tx_port.replace("/dev/", "")
                : "NOT PLUGGED"}
            </span>
          </div>

          {/* 60s Standby Override Toggle */}
          <div
            title={
              status.tx_connected
                ? "Override 60s auto-standby on Flight TX"
                : "Connect Flight TX via USB to override standby"
            }
            className={`flex items-center rounded-lg border border-slate-800 bg-[#0B0F19] p-0.5 font-mono text-[10px] ${
              !status.tx_connected ? "opacity-45" : ""
            }`}
          >
            {(
              [
                { id: "auto", label: "AUTO 60s" },
                { id: "keep_on", label: "KEEP ON" },
                { id: "standby", label: "STANDBY" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                disabled={!status.tx_connected || standbyBusy}
                onClick={() => onStandbyModeChange(opt.id)}
                className={`rounded px-2 py-1 font-semibold transition disabled:cursor-not-allowed ${
                  standbyMode === opt.id
                    ? opt.id === "keep_on"
                      ? "bg-emerald-500/20 text-emerald-300"
                      : opt.id === "standby"
                        ? "bg-amber-500/20 text-amber-300"
                        : "bg-cyan-500/20 text-cyan-300"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {/* Packet Rate */}
          <div className="flex items-center gap-1.5 rounded-lg border border-slate-800 bg-[#0B0F19] px-2.5 py-1 font-mono text-xs tabular-nums">
            <span className="text-slate-400">RATE</span>
            <span className="font-semibold text-cyan-300">
              {packetRateHz.toFixed(1)} Hz
            </span>
          </div>

          {/* Packet Loss */}
          <div
            className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1 font-mono text-xs tabular-nums ${
              (status.ground_stations.length > 0
                ? status.merged_packet_loss
                : status.packet_loss) > 0
                ? "border-amber-500/30 bg-amber-500/10 text-amber-300"
                : "border-slate-800 bg-[#0B0F19] text-slate-300"
            }`}
          >
            {(status.ground_stations.length > 0
              ? status.merged_packet_loss
              : status.packet_loss) > 0 && <AlertTriangle className="h-3.5 w-3.5" />}
            <span className="text-slate-400">LOSS</span>
            <span className="font-semibold">
              {status.ground_stations.length > 0
                ? status.merged_packet_loss
                : status.packet_loss}
            </span>
          </div>

          {/* LiPo Battery Voltage */}
          <div
            className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1 font-mono text-xs tabular-nums ${vbatColor}`}
          >
            <Battery className="h-3.5 w-3.5" />
            <span className="font-semibold">
              {vbat !== null ? `${vbat.toFixed(2)} V` : "--.-- V"}
            </span>
          </div>

          {/* Theme Toggle (Light XP Bliss / Dark) */}
          <button
            type="button"
            onClick={onToggleTheme}
            title="Switch between Light (XP Bliss) and Dark mode"
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#0B0F19] px-2.5 py-1 font-mono text-[11px] font-semibold text-slate-200 transition hover:border-cyan-400"
          >
            {theme === "xp" ? (
              <>
                <Sun className="h-3.5 w-3.5 text-amber-300" />
                LIGHT
              </>
            ) : (
              <>
                <Moon className="h-3.5 w-3.5 text-cyan-300" />
                DARK
              </>
            )}
          </button>
        </div>
      </div>
    </header>
  );
};
