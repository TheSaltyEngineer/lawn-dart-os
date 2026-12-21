import os

Import("env")

override = os.environ.get("LAWNDART_DEVICE_NAME", "").strip()
if override:
    env.BoardConfig().update("build.usb_product", override)
