"""Explicit live CLI + browser acceptance. Reads existing CAD pages; creates only a local workbench record."""
import argparse
import hashlib
import json
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / 'data/eda-preview-verification'


def check(url):
    OUTPUT.mkdir(parents=True, exist_ok=True)
    results = []
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={'width': 1680, 'height': 1050})
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(url)
        page.wait_for_load_state('networkidle')
        host = page.request.get(url + '/api/eda/schematic-context').json()
        assert host.get('pages'), host
        projects = page.request.get(url + '/api/projects').json()
        project = next((item for item in projects if item['name'] == '嘉立创原理图联调'), None)
        if project is None:
            response = page.request.post(url + '/api/projects', data={'name': '嘉立创原理图联调'})
            assert response.status == 201
            project = response.json()
        page.evaluate('(id) => { localStorage.setItem("harder.project", id); localStorage.setItem("harder.split", "65"); }', project['id'])
        page.reload(wait_until='networkidle')
        expect(page.locator('.project-title')).to_contain_text('嘉立创原理图联调')
        page.get_by_role('tab', name='原理图', exact=True).click()

        for target, label in [(host['pages'][0], 'single'), (next(item for item in reversed(host['pages']) if item['name'] == 'llc'), 'multi')]:
            page.get_by_role('button', name='读取嘉立创图页', exact=True).click()
            expect(page.locator('.schematic-source-picker')).to_be_visible(timeout=35000)
            page.get_by_label('选择原理图页').select_option(target['uuid'])
            page.get_by_role('button', name='读取所选图页', exact=True).click()
            expect(page.locator('.schematic-source-picker')).to_have_count(0, timeout=45000)
            expect(page.locator('.schematic-svg')).to_be_visible()
            assert page.locator('.drawing-canvas').evaluate('(canvas) => getComputedStyle(canvas).backgroundImage') == 'none'
            page.wait_for_function('() => { const image = document.querySelector(".schematic-svg"); return image && image.complete && image.naturalWidth > 0; }')
            expect(page.locator('.schematic-loading')).to_have_count(0)
            expect(page.locator('.canvas-footer')).to_contain_text('实际图纸 · 网络与封装尚未检查')
            response = page.request.get(url + f"/api/projects/{project['id']}/schematic")
            snapshot = response.json()
            assert snapshot['source'] == 'eda' and snapshot['checks'] == 'not_executed'
            expected_page = next(item for item in snapshot['pages'] if item['hostPageUuid'] == target['uuid'])
            expect(page.get_by_label('预览图页', exact=True)).to_have_value(expected_page['artifactId'])
            natural = page.locator('.schematic-svg').evaluate('(image) => ({width:image.naturalWidth,height:image.naturalHeight,src:image.getAttribute("src")})')
            image_response = page.request.get(url + natural['src'])
            assert image_response.status == 200
            svg = image_response.body()
            assert b'<svg' in svg and len(svg) > 1000
            results.append({'scenario': label, 'status': 'passed', 'pageCount': len(snapshot['pages']), 'svgBytes': len(svg), 'sha256': hashlib.sha256(svg).hexdigest(), 'naturalSize': natural, 'focusRestored': snapshot['focusRestored']})
            page.screenshot(path=str(OUTPUT / f'LIVE_SCHEMATIC_{label.upper()}.png'), full_page=True)
            print(f'PASS: live {label} export renders actual SVG in the right panel ({len(snapshot["pages"])} pages)')

        select = page.get_by_label('预览图页', exact=True)
        for sheet in snapshot['pages']:
            select.select_option(sheet['artifactId'])
            page.wait_for_function('(id) => { const image=document.querySelector(".schematic-svg"); return image && new URL(image.src).pathname.endsWith(id) && image.complete && image.naturalWidth>0; }', arg=sheet['artifactId'])
            expect(page.locator('.schematic-loading')).to_have_count(0)
        print('PASS: every live exported sheet loads, page binding and selection match')
        page.get_by_role('button', name='放大预览').click()
        expect(page.get_by_role('button', name='重置缩放')).to_have_text('120%')
        before = page.locator('.schematic-svg').evaluate('(image) => image.style.transform')
        box = page.locator('.drawing-canvas').bounding_box()
        page.mouse.move(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)
        page.mouse.down()
        page.mouse.move(box['x'] + box['width'] / 2 + 70, box['y'] + box['height'] / 2 + 40, steps=5)
        page.mouse.up()
        assert page.locator('.schematic-svg').evaluate('(image) => image.style.transform') != before
        page.get_by_role('button', name='适配图纸', exact=True).click()
        expect(page.get_by_role('button', name='重置缩放')).to_have_text('100%')
        print('PASS: zoom, drag and fit work on the actual SVG')

        selected = select.input_value()
        page.reload(wait_until='networkidle')
        expect(page.get_by_label('预览图页', exact=True)).to_have_value(selected)
        page.wait_for_function('() => document.querySelector(".schematic-svg")?.naturalWidth > 0')
        expect(page.locator('.schematic-loading')).to_have_count(0)
        after = page.request.get(url + '/api/eda/schematic-context').json()
        assert after['currentDocument'] == host['currentDocument'], 'Original EDA focus was not restored'
        print('PASS: reload retains the snapshot and host PCB focus is restored')

        page.set_viewport_size({'width': 390, 'height': 844})
        page.locator('.mobile-switch').get_by_role('button', name='设计工作区').click()
        expect(page.locator('.schematic-svg')).to_be_visible()
        expect(page.locator('.schematic-loading')).to_have_count(0)
        assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')
        page.screenshot(path=str(OUTPUT / 'LIVE_SCHEMATIC_MOBILE.png'), full_page=True)
        assert not errors, errors
        print('PASS: 390px live schematic renders with no browser errors or page overflow')
        (OUTPUT / 'LIVE_PREVIEW_RESULT.json').write_text(json.dumps({'status': 'passed', 'modelCalls': 0, 'hostWrites': 0, 'browserErrors': errors, 'checks': results}, ensure_ascii=False, indent=2), encoding='utf8')
        context.close()
        browser.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--url', default='http://127.0.0.1:3001')
    check(parser.parse_args().url)
