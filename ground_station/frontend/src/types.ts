export interface TelemetryFrame {
  type: "telem";
  pkt: number;
  ts: number;
  ax: number;
  ay: number;
  az: number;
  gx: number;
  gy: number;
  gz: number;
  vbat: number;
  rssi: number;
  snr: number;
}

export interface PortInfo {
  device: string;
  description: string;
  role: "ground_rx" | "flight_tx" | "unknown";
}

export interface SystemStatus {
  rx_port: string | null;
  rx_connected: boolean;
  rx2_port: string | null;
  rx2_connected: boolean;
  tx_port: string | null;
  tx_connected: boolean;
  available_ports: PortInfo[];
  session_log_file: string | null;
  packet_count: number;
  packet_loss: number;
  rx2_packet_count: number;
  rx2_packet_loss: number;
}

export interface RxChannelStats {
  latestRssi: number | null;
  latestSnr: number | null;
  avgRssi: number | null;
  minRssi: number | null;
  maxRssi: number | null;
  avgSnr: number | null;
  count: number;
  loss: number;
}

export interface AntennaCompareData {
  timesSec: number[];
  rssiA: (number | null)[];
  rssiB: (number | null)[];
  snrA: (number | null)[];
  snrB: (number | null)[];
  statsA: RxChannelStats;
  statsB: RxChannelStats;
  matchedCount: number;
  avgDeltaRssi: number | null; // B - A (positive = Antenna B stronger)
  avgDeltaSnr: number | null;  // B - A (positive = Antenna B cleaner)
}

export interface FlashInfo {
  used_bytes: number;
  total_bytes: number;
  record_count: number;
  percent_used: number;
}

export interface DumpProgress {
  records_read: number;
  total_records: number;
  percent: number;
}

export interface LogFileInfo {
  filename: string;
  size_bytes: number;
  modified_at: string;
}

export interface ParsedFlightCsv {
  filename: string;
  timesSec: number[];
  ax: number[];
  ay: number[];
  az: number[];
  gTotal: number[];
  gx: number[];
  gy: number[];
  gz: number[];
  vbat: number[];
  peakG: number;
  maxGyro: number;
  durationSec: number;
}
