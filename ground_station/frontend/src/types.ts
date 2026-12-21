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
  ch?: number | null;
  freq?: number | null;
  mask?: number | null;
  mode?: string | null;
  lat?: number | null;
  lon?: number | null;
  alt_m?: number | null;
  sats?: number | null;
  fix_age_s?: number | null;
  gps_ok?: number | null;
  low_bat?: number | null;
  rec_ch?: number | null;
  armed?: number | null;
  has_flash?: number | null;
  gs?: string | null;
}

export interface LoraAckEvent {
  cmd_id?: number | null;
  cmd_type?: number | null;
  status?: number | null;
  rec_ch?: number | null;
  flash_records?: number | null;
  flash_used?: number | null;
  total_chunks?: number | null;
  error?: string | null;
  queued_reply?: string | null;
  station_id?: string | null;
}

export interface LoraDumpState {
  active: boolean;
  chunkIdx: number;
  totalChunks: number;
  recordsRead: number;
  percent: number;
  filename: string | null;
  aborted: boolean;
  completed: boolean;
}

export interface AfhChannelStats {
  ch: number;
  freqMhz: number;
  hopOrder: number;
  active: boolean;
  hits: number;
  lastRssi: number | null;
  avgRssi: number | null;
  minRssi: number | null;
  maxRssi: number | null;
  lastSnr: number | null;
  avgSnr: number | null;
  lastSeenMs: number | null;
}

export interface AfhHopEvent {
  id: number;
  pkt: number;
  tsMs: number;
  arrivalPerfMs: number;
  ch: number;
  freqMhz: number;
  jumpMhz: number | null;
  rssi: number;
  snr: number;
  mask: number | null;
  mode: string;
}

export interface AfhLiveData {
  channels: AfhChannelStats[];
  recentHops: AfhHopEvent[];
  currentCh: number | null;
  currentFreqMhz: number | null;
  currentMask: number;
  activeCount: number;
  currentMode: string;
  totalHops: number;
  hopRateHz: number;
  lastPacketMs: number | null;
}

export interface TxAfhInfo {
  ch: number;
  freq: number;
  mask: number;
  active: number;
  hops: number;
  noise_dbm: number[];
  raw: string;
}

export interface RxAfhStatus {
  state: string;
  phy: string;
  ch: number;
  freq: number;
  mask: number;
  active: number;
  missed: number;
  hops: number;
  losses: number;
  raw: string;
  name?: string;
}

export interface PortInfo {
  device: string;
  description: string;
  role: "ground_rx" | "flight_tx" | "unknown";
  name?: string | null;
  serial_number?: string | null;
}

export interface GroundStationInfo {
  station_id: string;
  name: string;
  device: string;
  transport: "usb" | "ble";
  connected: boolean;
  packet_count: number;
  packet_loss: number;
  latest_rssi: number | null;
  latest_snr: number | null;
  latest_ch: number | null;
  latest_freq: number | null;
  latest_mode: string | null;
  session_log_file: string | null;
  afh_status: RxAfhStatus | null;
}

export interface SystemStatus {
  rx_port: string | null;
  rx_connected: boolean;
  rx2_port: string | null;
  rx2_connected: boolean;
  tx_port: string | null;
  tx_connected: boolean;
  tx_name?: string | null;
  available_ports: PortInfo[];
  session_log_file: string | null;
  packet_count: number;
  packet_loss: number;
  rx2_packet_count: number;
  rx2_packet_loss: number;
  ground_stations: GroundStationInfo[];
  uplink_station_id: string | null;
  merged_packet_count: number;
  merged_packet_loss: number;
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
