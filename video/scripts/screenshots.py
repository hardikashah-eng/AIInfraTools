#!/usr/bin/env python3
"""Retakes the two screenshots in public/ from the tools' own built pages (run after their dist/ changes).

    pip install playwright && python3 scripts/screenshots.py [--chrome /usr/bin/google-chrome]

public/sizer.jpg: the Inference Sizer with DeepSeek-V4-Pro on B200; public/fleetscope.jpg: FleetScope's
"Hybrid chat burst" template at its first breach. 1600x900, JPEG quality 92.
"""
import argparse, asyncio, pathlib
from playwright.async_api import async_playwright

HERE = pathlib.Path(__file__).resolve().parent.parent
REPO = HERE.parent

async def main(chrome):
    async with async_playwright() as p:
        b = await p.chromium.launch(executable_path=chrome, args=['--no-sandbox']) if chrome else await p.chromium.launch()
        pg = await b.new_page(viewport={'width': 1600, 'height': 900})
        await pg.goto((REPO / 'inference-sizer/dist/index.html').as_uri()); await pg.wait_for_timeout(1500)
        await pg.select_option('#in-model', 'deepseek-v4-pro'); await pg.wait_for_timeout(1500)
        await pg.screenshot(path=str(HERE / 'public/sizer.jpg'), type='jpeg', quality=92)
        await pg.goto((REPO / 'fleetscope/dist/index.html').as_uri()); await pg.wait_for_timeout(2500)
        await pg.screenshot(path=str(HERE / 'public/fleetscope.jpg'), type='jpeg', quality=92)
        await b.close()

if __name__ == '__main__':
    a = argparse.ArgumentParser(); a.add_argument('--chrome'); asyncio.run(main(a.parse_args().chrome))
