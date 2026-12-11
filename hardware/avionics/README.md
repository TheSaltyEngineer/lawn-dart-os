# Lawn Dart OS — Avionics Package (`lawn_dart_avionics`)

Compact 4-layer amateur rocketry flight computer carrier PCB designed in KiCad 10 for the Seeed Studio **XIAO ESP32-S3 Plus** (`U1`).

## 1. Mechanical & Stackup Specifications

| Parameter | Specification |
|---|---|
| Dimensions | `1.00" × 2.50"` (`25.40 mm × 63.50 mm`), 1.0 mm rounded corners |
| Mounting | 4× `M3` grounded mounting holes (`H1`–`H4`, 3.2 mm drill) |
| Layer Stackup | 4-layer, 1.6 mm FR4, ENIG (`F.Cu` Signal / `In1.Cu` Solid `GND` Plane / `In2.Cu` Signal & Power / `B.Cu` Signal & Power) |
| Minimum Clearances | `0.127 mm` (5 mil) trace-to-trace / via clearance, `0.20 mm` hole-to-hole, `0.25 mm / 0.45 mm` vias |
| MCU Mounting | Surface-mount directly onto `F.Cu` via castellated + bottom SMD pads (`Seeed_XIAO_ESP32S3_Plus_SMD`); top B2B header kept free for Wio-SX1262 LoRa add-on |

## 2. Power & Supercapacitor Holdup Architecture

- **1S LiPo Input & USB-C Charging (`J1` → `U1`):** Battery (`J1` WAGO `2059-302/998-403`) connects directly to the XIAO ESP32-S3 Plus bottom `BAT+` (`VBAT`) and `BAT-` (`GND`) pads so plugging USB-C into the XIAO charges the cell natively. `D16/GPIO10` is left NC for the XIAO's internal battery divider ADC.
- **Boosted 5 V Rail (`U2` TPS61022RWUR + `D1` B540C):**
  - Enabled by `PWR_5V_EN` (`D5/GPIO6`), `U2` boosts `VBAT` through `L1` (`1.0 µH`) to `V_BOOST = 0.6 V × (1 + 787 kΩ / 100 kΩ) = 5.32 V` (`R2 = 787k 1%`, `R3 = 100k 1%`).
  - Feeds `VSYS_5V ≈ 5.05 V` through reverse-blocking Schottky rectifier `D1` (**B540C**).
- **Supercapacitor Backup & Brownout Holdup (`U3` MAX38889ATA+T + `C26` 0.47 F / 5.5 V Dual-Cell):**
  - Reversible buck/boost (`L2 = 0.47 µH`) charges Eaton `KR-5R5C474-R` (`C26`) and backs up `VSYS_5V` (both pyro channels and 3.3 V logic) during LiPo disconnect or high-current ejection brownout:
    - Charge current limit (`R4 = 33.2k 1%`): ~`3 A` (`ISET`).
    - Supercap upper & ready thresholds (`R5 = 4.22M`, `R6 = 33.2k`, `R7 = 499k`): `V_CAP_MAX ≈ 4.76 V`, `V_CAP_RDY ≈ 4.46 V`.
    - System backup threshold (`R8 = 2.87M`, `R9 = 1.00M`): `V_SYS_BK ≈ 4.64 V`.
- **3.3 V Aux & Backup LDO (`U4` AP2112K-3.3 + `D2` PMEG2010AEH):**
  - Regulated from `VSYS_5V` (enabled by `PWR_5V_EN`) to `3V3_AUX`, and diode-ORed through low-Vf Schottky `D2` into `+3V3` to hold up the MCU and sensors during pyro firing or battery sag.

## 3. XIAO ESP32-S3 Plus Pinout & Bus Assignments

| XIAO Pin | ESP32-S3 GPIO | Net | Subsystem / Notes |
|---|---|---|---|
| `D0` | `GPIO1` | `HALL_WAKE` | `U5` **DRV5012EADMRR** bipolar latch Hall switch (`SEL`→`GND` 20 Hz, S=Wake, N=Sleep) |
| `D1` | `GPIO2` | `DROGUE_CONT` | Drogue pyro continuity ADC divider (`100k / 100k + 10 nF`) |
| `D2` | `GPIO3` | `MAIN_CONT` | Main pyro continuity ADC divider (`100k / 100k + 10 nF`) |
| `D3` | `GPIO4` | `DROGUE_FIRE` | `Q1` **AO3400A** logic-level NMOS gate (`100 Ω` series, `100k` pull-down, `D3` B340A flyback) |
| `D4` | `GPIO5` | `MAIN_FIRE` | `Q2` **AO3400A** logic-level NMOS gate (`100 Ω` series, `100k` pull-down, `D4` B340A flyback) |
| `D5` | `GPIO6` | `PWR_5V_EN` | Enables `U2` (TPS61022), `U3` (MAX38889), `U4` (AP2112K-3.3), and `U10` (`nSLEEP`) |
| `D6` | `GPIO43` | `GPS_RX` | UART TX from XIAO → `R15` (`1 kΩ`) → `U9` **NEO-M9N** RXD |
| `D7` | `GPIO44` | `GPS_TX` | `U9` **NEO-M9N** TXD → `R16` (`1 kΩ`) → UART RX on XIAO |
| `D8`–`D10` | `GPIO7`–`9` | `SPI_SCK`, `SPI_MISO`, `SPI_MOSI` | Shared SPI bus (Wio-SX1262 LoRa on B2B + `U6`, `U7`, `U8` sensors) |
| `D11` | `GPIO38` | `BUZZ_PWM` | Complementary 5 V H-bridge drive via `U10` **DRV8837CDSGR** + `U11` **SN74LVC1G04** → `BZ1` (`PKLCS1212E4001-R1`, ~10 Vpp) |
| `D12`–`D15` | `GPIO39`–`42` | NC on carrier | Reserved for stacked Wio-SX1262 LoRa B2B connector |
| `D16` | `GPIO10` | NC on carrier | Reserved internally on XIAO ESP32-S3 Plus for `VBAT` ADC divider |
| `D17` | `GPIO13` | `CS_IMU` | `U7` **LSM6DSO32TR** ±32g 6-axis IMU chip select (`10k` pull-up) |
| `D18` | `GPIO12` | `CS_HIGHG` | `U6` **H3LIS331DLTR** ±400g 3-axis accelerometer chip select (`10k` pull-up) |
| `D19` | `GPIO11` | `CS_BARO` | `U8` **LPS22DFTR** SPI barometer chip select (`10k` pull-up) |

### GNSS RF Front-End (`U9` u-blox NEO-M9N-00B + `J4` Hirose U.FL)
- Multi-GNSS 25 Hz receiver (`VDD_USB` tied to `GND`, `V_BCKP` fed from `+3V3`).
- Active antenna bias-T: `VCC_RF` → `R30` (`10 Ω`) → `L3` (`47 nH`) → `RF_IN`, bypassed by `C25` (`10 nF`). Remove `L3` if using a passive antenna.

## 4. Zero-GPIO Status LEDs (`0 µA` in Sleep)

All 5 status LEDs (`D5`–`D9`, 0603) operate purely in hardware off `VSYS_5V`, `MAX38889` status flags, and pyro continuity dividers—consuming zero GPIOs and `0 µA` when `PWR_5V_EN` is low in sleep mode:

| Ref | Silk | Color | Function / Drive Circuit |
|---|---|---|---|
| `D5` | `5V` | Red | **5V Armed / System Active** — sourced directly from `VSYS_5V` via `R25` (`2.2 kΩ`) |
| `D6` | `CG` | Blue | **Supercap Charging** — sunk by active-low `CAP_RDY_N` (`U3` pin 12) via `R26` (`2.2 kΩ`) |
| `D7` | `RD` | Green | **Supercap Ready** — driven when `CAP_RDY_N` releases `Q3` (`BSS138` inverter) via `R27` (`2.2 kΩ`) |
| `D8` | `DG` | Yellow | **Drogue Continuity** — `VSYS_5V` → `R28` (`4.7 kΩ`) → LED → `DROGUE_D` (`J2:2` ematch return to `GND`) |
| `D9` | `MN` | Yellow | **Main Continuity** — `VSYS_5V` → `R29` (`4.7 kΩ`) → LED → `MAIN_D` (`J3:2` ematch return to `GND`) |

## 5. Verification & Exports

- **Schematic ERC:** `kicad-cli sch erc --severity-all --exit-code-violations` — **0 violations** (91 components, 76 nets).
- **PCB DRC:** `kicad-cli pcb drc --refill-zones --severity-all --exit-code-violations` — **0 violations, 0 unconnected items** (2,244 track segments, 221 vias, 0 courtyard overlaps).
- **Files:**
  - Schematic: `lawn_dart_avionics.kicad_sch` (SVG render: `renders/lawn_dart_avionics.svg`)
  - PCB: `lawn_dart_avionics.kicad_pcb` (3D renders: `renders/pcb_top.png`, `renders/pcb_bottom.png`, `renders/pcb_3d_iso.png`)
  - BOM: `BOM.csv`
  - Custom Libraries & 3D Models: `LawnDart_Avionics.kicad_sym`, `LawnDart_Avionics.pretty/`, `3dmodels/`

## 6. Pre-Fabrication Checklist

Before sending Gerbers to fabrication, double-check the two custom mechanical footprints against their vendor drawings:
1. **`LawnDart_Avionics:Seeed_XIAO_ESP32S3_Plus_SMD`**: verify bottom B2B/extended SMD pad X/Y pitch and `BAT+`/`BAT-` coordinates against Seeed Studio's official XIAO ESP32-S3 Plus DXF/hardware mechanical drawing.
2. **`LawnDart_Avionics:WAGO_2059-302_998-403_SMD`**: verify 3.0 mm pitch pad spacing, pad size, and wire-entry orientation (board bottom edge) against WAGO's official CAx STEP/land-pattern datasheet for `2059-302/998-403`.
