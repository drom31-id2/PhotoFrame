"""One real Chrome acceptance of the already-built PF18 binary, on a disposable runner."""
import base64
import hashlib
import json
import os
from pathlib import Path
import subprocess
import time
import urllib.request

root = Path(os.environ["RUNNER_TEMP"]) / "pfs-acceptance"
root.mkdir()
base = root / "fixture"
base.mkdir()
out = Path("acceptance-report")
out.mkdir(exist_ok=True)
url = "http://127.0.0.1:18766"
driver = "http://127.0.0.1:19515"
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
session = None
backend = None
chromedriver = None

def req(address, data=None, method=None, timeout=15):
    body = None if data is None else json.dumps(data).encode()
    with opener.open(urllib.request.Request(address, body, {"Content-Type": "application/json"}, method=method), timeout=timeout) as r:
        return json.load(r)

def until(fn, label, timeout=35):
    end = time.monotonic() + timeout
    last = None
    while time.monotonic() < end:
        try:
            value = fn()
            if value:
                return value
        except Exception as exc:
            last = str(exc)
        time.sleep(.2)
    raise AssertionError(f"{label}: timeout; last error={last}")

def wd(path, data=None, method=None):
    return req(driver + "/session/" + session + path, data, method)["value"]

def js(code, *args):
    return wd("/execute/sync", {"script":code,"args":args})

def button(label):
    return "Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()===arguments[0])"

def click_label(label, dialog=None):
    # Schedule the real DOM button event, then handle the native JS dialog
    # via WebDriver (no replacing prompt/confirm or mocking the application).
    assert js("return !!("+button(label)+") && !("+button(label)+").disabled",label), label
    js("const b="+button(label)+";setTimeout(()=>b.click(),0);return true", label)
    if dialog is not None:
        until(lambda: wd("/alert/text"), "native dialog")
        if isinstance(dialog,str):
            wd("/alert/text",{"text":dialog})
        wd("/alert/accept",{})

def click_card(name):
    selector = "//button[contains(@class,'photo')][span/text()='"+name+"']"
    obj = wd("/element",{"using":"xpath","value":selector})
    eid = obj["element-6066-11e4-a52e-4f735466cecf"]
    wd("/element/"+eid+"/click",{})
    assert js("return [...document.querySelectorAll('.photo')].find(c=>c.querySelector('span').textContent===arguments[0])?.getAttribute('aria-pressed')",name) == "true"

def state():
    return js("""return {cards:[...document.querySelectorAll('.photo')].map(c=>({name:c.querySelector('span').textContent,x:c.style.left,y:c.style.top,loaded:c.querySelector('img').naturalWidth>0})), status:document.querySelector('#status').textContent, ready:!document.querySelector('#refresh').disabled&&[...document.querySelectorAll('button')].some(b=>b.textContent==='Создать альбом'&&!b.disabled), album:document.querySelector('#albums button')?.textContent||''}""")

def ready(count, album=None):
    def check():
        s=state()
        return s if s["ready"] and len(s["cards"])==count and all(c["loaded"] for c in s["cards"]) and (album is None or s["album"]==album) else None
    return until(check, f"UI cards={count}, album={album}")

def members(album):
    return set(req(url+"/api/v1/albums/"+album+"/photos"))

def shot(name):
    (out/(name+".png")).write_bytes(base64.b64decode(wd("/screenshot")))

def hashes():
    return {str(p.relative_to(base)):hashlib.sha256(p.read_bytes()).hexdigest() for p in base.rglob("*.png")}

try:
    exe=Path("delivery/photoframe-sync.exe").resolve(strict=True)
    expected="380b82a83478f1dc96cee37c48ff9036a4f6b60c178b89ffb865a8de5160b7ba"
    assert hashlib.sha256(exe.read_bytes()).hexdigest()==expected,"EXE digest mismatch"
    env=os.environ.copy()
    env.update(PFS_PORT="18766",PFS_DESK_HEADLESS="1",PFS_LAN_ENABLED="0")
    with (out/"backend.log").open("wb") as log:
        backend=subprocess.Popen([str(exe),"--catalog-desk-test",str(base)],env=env,stdout=log,stderr=subprocess.STDOUT)
        until(lambda: req(url+"/api/v1/desk/capabilities").get("album_write"),"synthetic server",60)
        initial=hashes()
        assert len(initial)==5,"Expected five synthetic PNG files"
        snapshot=req(url+"/api/v1/snapshot?page_size=24")
        ids={i["name"]:i["photo_uid"] for i in snapshot["items"]}
        assert len(ids)==5 and "01.png" in ids and "03.png" in ids,"Unexpected fixture metadata"
        driver_exe=Path(os.environ.get("CHROMEWEBDRIVER",""))/"chromedriver.exe"
        command=str(driver_exe) if driver_exe.is_file() else "chromedriver"
        with (out/"chromedriver.log").open("wb") as log2:
            chromedriver=subprocess.Popen([command,"--port=19515","--verbose"],stdout=log2,stderr=subprocess.STDOUT)
            until(lambda: req(driver+"/status")["value"]["ready"],"ChromeDriver")
            options={"args":["--headless=new","--window-size=1440,1000","--no-first-run","--no-default-browser-check","--disable-background-networking","--user-data-dir="+str(root/"chrome-profile")]}
            binary=Path(os.environ["ProgramFiles"])/"Google"/"Chrome"/"Application"/"chrome.exe"
            if binary.is_file():
                options["binary"]=str(binary)
            # Chrome startup may exceed the default 15-second HTTP command deadline.
            result=req(driver+"/session",{"capabilities":{"alwaysMatch":{"browserName":"chrome","unhandledPromptBehavior":"ignore","goog:chromeOptions":options}}},timeout=90)
            session=result["value"]["sessionId"]
            wd("/url",{"url":url+"/ipad/desk/"})
            until(lambda: js("return !!document.querySelector('#connect button')"),"desk page")
            js("document.querySelector('#connect button').click()")
            ready(5)
            click_label("Создать альбом","Acceptance")
            ready(5,"Acceptance · 0")
            album=next(a["album_id"] for a in req(url+"/api/v1/albums") if a["name"]=="Acceptance")
            click_card("01.png")
            click_label("Acceptance · 0",True)
            ready(4,"Acceptance · 1")
            assert members(album)=={ids["01.png"]},"single membership"
            click_label("Начать заново",True)
            before=ready(5,"Acceptance · 1")
            neighbor=next(c for c in before["cards"] if c["name"]=="05.png")
            click_card("01.png")
            click_card("03.png")
            click_label("Acceptance · 1",True)
            after=ready(3,"Acceptance · 2")
            assert members(album)=={ids["01.png"],ids["03.png"]},"group membership"
            assert next(c for c in after["cards"] if c["name"]=="05.png")==neighbor,"neighbor moved"
            shot("01-sorted")
            click_label("Отменить сортировку")
            undone=ready(5,"Acceptance · 1")
            assert members(album)=={ids["01.png"]},"undo removed existing membership"
            assert next(c for c in undone["cards"] if c["name"]=="05.png")==neighbor,"neighbor moved on undo"
            assert hashes()==initial,"original PNG paths or hashes changed"
            shot("02-undone")
            (out/"RESULT.txt").write_text("PASS: actual Windows EXE, Chrome, preview decoding, single/group album assignment, stable neighboring card, undo preserves existing membership, original PNG paths and SHA-256 unchanged.\n",encoding="utf-8")
            print((out/"RESULT.txt").read_text())
except Exception as exc:
    (out/"RESULT.txt").write_text("FAIL: "+repr(exc)+"\n",encoding="utf-8")
    if session:
        try:
            shot("failure")
            print(state())
        except Exception:
            pass
    raise
finally:
    if session:
        try:
            wd("",method="DELETE")
        except Exception:
            pass
    for process in (chromedriver,backend):
        if process and process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
