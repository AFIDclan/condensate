// Build a signed release of the desktop app and publish it to the Condensate server:
//   - Windows: the installer, under its versioned name and as Condensate-setup.exe (the link to share)
//   - Linux: an AppImage (updates itself) and a .deb, built on the server over ssh
//   - latest.json, which installed apps poll to update themselves
//   - index.html, the download page at <server>/download/
//   - condensate-godot.zip, the Godot multiplayer addon (sdk/godot/addons/condensate)
//   - condensate-js.tgz, the JavaScript and React multiplayer package (sdk/js)
//   - Condensate.apk, the Android companion app (android/), when the Android SDK is installed here
//
// Usage: node scripts/release.mjs ["release notes"] [--only windows|linux|android|page]
// Windows builds on this machine. Linux builds in ~/condensate on the deploy host, which needs
// Rust, Node in ~/.local/node and the Tauri Linux packages (see README). The signing key at
// ~/.tauri/condensate.key is streamed to that build over ssh and never written to disk there.
// `--only page` rebuilds just the download page from the published latest.json; `--only android`
// does that plus building and uploading the APK.
// Env: CONDENSATE_DEPLOY_HOST (default oort-tunnel), CONDENSATE_SERVER (public URL).
import { execSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
const client = join(here, "..");
const repo = join(client, "..");
const host = process.env.CONDENSATE_DEPLOY_HOST ?? "oort-tunnel";
const conf = JSON.parse(readFileSync(join(client, "src-tauri", "tauri.conf.json"), "utf8"));
const server = (process.env.CONDENSATE_SERVER ?? conf.plugins.updater.endpoints[0].replace(/\/download\/latest\.json$/, "")).replace(/\/$/, "");

const args = process.argv.slice(2);
const onlyAt = args.indexOf("--only");
const only = onlyAt >= 0 ? args.splice(onlyAt, 2)[1] : null;
if (only && !["windows", "linux", "android", "page"].includes(only)) throw new Error("--only takes windows, linux, android or page");
const pageOnly = only === "page" || only === "android";
const buildWindows = !only || only === "windows";
const buildLinux = !only || only === "linux";

const out = mkdtempSync(join(tmpdir(), "condensate-release-"));
const download = (file) => `${server}/download/${file}`;
const published = only ? await fetch(download("latest.json")).then((res) => (res.ok ? res.json() : null)).catch(() => null) : null;

let version = conf.version;
let platforms = {};
const uploads = []; // files in `out` to copy to the server, before index.html and latest.json

if (!only || only === "android") {
  const apk = buildAndroid(only === "android");
  if (apk) {
    copyFileSync(apk, join(out, "Condensate.apk"));
    uploads.push("Condensate.apk");
  }
}

if (pageOnly) {
  if (!published) throw new Error(`no latest.json at ${download("latest.json")} to build the page from`);
  version = published.version;
  platforms = published.platforms ?? {};
} else {
  const keyPath = join(homedir(), ".tauri", "condensate.key");
  if (!existsSync(keyPath)) throw new Error(`missing signing key ${keyPath}`);
  const key = readFileSync(keyPath, "utf8");

  if (buildWindows) {
    if (process.platform !== "win32") throw new Error("the Windows build has to run on Windows (or pass --only linux)");
    console.log(`Building Condensate ${version} for Windows...`);
    execSync("npm run tauri build", {
      cwd: client,
      stdio: "inherit",
      env: { ...process.env, TAURI_SIGNING_PRIVATE_KEY: key, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "" },
    });
    const bundle = join(repo, "target", "release", "bundle", "nsis");
    const installer = `Condensate_${version}_x64-setup.exe`;
    copyFileSync(join(bundle, installer), join(out, installer));
    copyFileSync(join(bundle, installer), join(out, "Condensate-setup.exe"));
    uploads.push(installer, "Condensate-setup.exe");
    platforms["windows-x86_64"] = { signature: readFileSync(join(bundle, `${installer}.sig`), "utf8").trim(), url: download(installer) };
  }

  if (buildLinux) {
    await syncSource();
    console.log(`Building Condensate ${version} for Linux on ${host}...`);
    ssh(
      [
        "set -e",
        'export PATH="$HOME/.local/node/bin:$HOME/.cargo/bin:$PATH"',
        "cd ~/condensate/client",
        "npm ci --no-audit --no-fund --loglevel=error",
        'export TAURI_SIGNING_PRIVATE_KEY="$(cat)" TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""',
        "npx tauri build",
      ],
      { input: key, stdio: ["pipe", "inherit", "inherit"] },
    );
    // Copy the bundles into the public downloads folder and report their signatures.
    const report = ssh(
      [
        "set -e",
        "B=~/condensate/target/release/bundle",
        "D=~/condensate-server/data/downloads",
        `A=$(ls "$B"/appimage/*_${version}_*.AppImage)`,
        `DEB=$(ls "$B"/deb/*_${version}_*.deb)`,
        'cp "$A" "$DEB" "$D/"',
        'cp "$A" "$D/Condensate-x86_64.AppImage"',
        'cp "$DEB" "$D/Condensate-amd64.deb"',
        'echo "appimage=$(basename "$A")"',
        'echo "appimage_sig=$(cat "$A.sig")"',
        'echo "deb=$(basename "$DEB")"',
        'if [ -f "$DEB.sig" ]; then echo "deb_sig=$(cat "$DEB.sig")"; fi',
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    const r = Object.fromEntries(report.split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
    const appimage = { signature: r.appimage_sig, url: download(r.appimage) };
    platforms["linux-x86_64"] = appimage;
    platforms["linux-x86_64-appimage"] = appimage;
    // Installs from the .deb update themselves too, when the updater signed it.
    if (r.deb_sig) platforms["linux-x86_64-deb"] = { signature: r.deb_sig, url: download(r.deb) };
  }

  if (only) {
    // Keep the other platform's entries if they are for this same version.
    if (published?.version === version) {
      for (const [k, v] of Object.entries(published.platforms ?? {})) platforms[k] ??= v;
    } else if (published) {
      console.warn(`latest.json was for ${published.version}; only ${only} will be offered ${version}.`);
    }
  }

  writeFileSync(join(out, "condensate-godot.zip"), zipFolder(join(repo, "sdk", "godot"), "addons/condensate"));
  uploads.push("condensate-godot.zip");
  packJs();
  uploads.push("condensate-js.tgz");
  writeFileSync(join(out, "latest.json"), JSON.stringify({ version, notes: args[0] ?? `Condensate ${version}`, pub_date: new Date().toISOString(), platforms }, null, 2));
}

// The page offers the APK if this release has one or the server already does.
const hasAndroid = uploads.includes("Condensate.apk") || (await fetch(download("Condensate.apk"), { method: "HEAD" }).then((r) => r.ok).catch(() => false));
// The page links each installer under its versioned name: a name that never changes lets a
// browser hand back the copy it downloaded for an older version.
const named = (key, fallback) => (platforms[key] ? platforms[key].url.split("/").pop() : fallback);
const names = {
  windows: "windows-x86_64" in platforms ? named("windows-x86_64") : null,
  appimage: "linux-x86_64" in platforms ? named("linux-x86_64") : null,
  deb: "linux-x86_64" in platforms ? named("linux-x86_64-deb", `Condensate_${version}_amd64.deb`) : null,
};
writeFileSync(join(out, "index.html"), downloadPage(version, names, hasAndroid));

console.log(`Uploading to ${host}...`);
// latest.json goes last, so apps only see the update once the installers are in place.
const files = [...uploads, "index.html", ...(pageOnly ? [] : ["latest.json"])].map((f) => `"${join(out, f)}"`).join(" ");
execSync(`scp -q ${files} ${host}:condensate-server/data/downloads/`, { stdio: "inherit" });
console.log(pageOnly ? `Updated the download page${uploads.includes("Condensate.apk") ? " and the Android app" : ""}: ${server}/download/` : `Published ${version} (${Object.keys(platforms).join(", ")}): ${server}/download/`);

/** Build the Android app's APK; returns its path, or null when the Android SDK isn't installed
 *  here (unless `required`). */
function buildAndroid(required) {
  const android = join(repo, "android");
  const sdk = process.env.ANDROID_HOME ?? join(process.env.LOCALAPPDATA ?? join(homedir(), "Android"), process.env.LOCALAPPDATA ? "Android/Sdk" : "Sdk");
  if (!existsSync(sdk)) {
    if (required) throw new Error(`no Android SDK at ${sdk} (set ANDROID_HOME)`);
    console.warn(`Skipping the Android app: no Android SDK at ${sdk}.`);
    return null;
  }
  const localProps = join(android, "local.properties");
  if (!existsSync(localProps)) writeFileSync(localProps, `sdk.dir=${sdk.replace(/\\/g, "/")}\n`);
  // Android Studio's bundled JDK, unless JAVA_HOME says otherwise.
  const studioJdk = process.platform === "win32" ? "C:/Program Files/Android/Android Studio/jbr" : null;
  const env = { ...process.env, ...(process.env.JAVA_HOME || !studioJdk ? {} : { JAVA_HOME: studioJdk }) };
  console.log("Building the Android app...");
  execSync("npm run build:mobile", { cwd: client, stdio: "inherit" });
  // By full path: Windows may be set not to run programs from the current folder by name.
  const gradlew = join(android, process.platform === "win32" ? "gradlew.bat" : "gradlew");
  execSync(`"${gradlew}" assembleRelease -q`, { cwd: android, stdio: "inherit", env });
  return join(android, "app", "build", "outputs", "apk", "release", "app-release.apk");
}

/** Build the JavaScript multiplayer package into `out`. */
function packJs() {
  const js = join(repo, "sdk", "js");
  execSync("npm ci --no-audit --no-fund --loglevel=error && npm run -s build", { cwd: js, stdio: "inherit" });
  const [{ filename }] = JSON.parse(execSync(`npm pack --json --pack-destination "${out}"`, { cwd: js, encoding: "utf8" }));
  renameSync(join(out, filename), join(out, "condensate-js.tgz"));
}

/** The download page: one button for the visitor's OS, the other downloads as small links, install tips folded away. */
function downloadPage(version, names, hasAndroid) {
  const hasWindows = !!names.windows;
  const hasLinux = !!names.appimage;
  const options = [
    hasWindows && { id: "windows", label: "Windows", button: "Download for Windows", href: names.windows },
    hasLinux && { id: "linux", label: "Linux AppImage", button: "Download for Linux", href: names.appimage },
    hasLinux && { id: "deb", label: ".deb", button: "Download .deb", href: names.deb },
    hasAndroid && { id: "android", label: "Android", button: "Download for Android", href: "Condensate.apk" },
  ].filter(Boolean);
  const help = [
    hasWindows && `<p><b>Windows</b> If SmartScreen warns you, click <i>More info</i>, then <i>Run anyway</i>.</p>`,
    hasAndroid && `<p><b>Android</b> The phone app is for browsing the store and chatting with friends; games install and run on a computer. Open the downloaded file, and if Android asks, allow your browser to install apps.</p>`,
    hasLinux && `<p><b>AppImage</b> Run <code>chmod +x ${names.appimage}</code>, then open it. Ubuntu 24.04+ also needs <code>sudo apt install libfuse2t64</code>.</p>`,
    hasLinux && `<p><b>.deb</b> <code>sudo apt install ./${names.deb}</code></p>`,
  ].filter(Boolean);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Condensate</title>
<link rel="icon" href="data:image/svg+xml,${encodeURIComponent(readFileSync(join(client, "public", "icon.svg"), "utf8"))}">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Bebas+Neue&family=Inter:wght@400;600&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#08080a;color:#f4f4f6;font:15px/1.5 Inter,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
main{width:100%;max-width:400px;padding:48px 16px;text-align:center}
.mark svg{display:block;width:72px;height:72px;margin:0 auto}
h1{font:400 60px/1 "Bebas Neue",Impact,sans-serif;letter-spacing:.05em;margin:20px 0 6px}
.tag{margin:0;color:rgba(235,235,240,.5)}
.btn{display:block;margin:36px 0 14px;padding:14px;border-radius:10px;background:#f4f4f6;color:#08080a;font-weight:600;text-decoration:none;transition:background .15s}
.btn:hover{background:#fff}
.more{margin:0;font-size:13px;color:rgba(235,235,240,.35)}
.more a{color:rgba(235,235,240,.6);text-decoration:none}
.more a:hover{color:#f4f4f6}
.sep{margin:0 8px}
details{margin-top:48px;font-size:13px;color:rgba(235,235,240,.55);text-align:left}
summary{cursor:pointer;list-style:none;text-align:center;color:rgba(235,235,240,.35)}
summary::-webkit-details-marker{display:none}
summary:hover{color:rgba(235,235,240,.7)}
details p{margin:12px 0 0}
details b{display:block;font-weight:600;color:#f4f4f6}
code{font:12px ui-monospace,Consolas,monospace;color:#f4f4f6;background:rgba(255,255,255,.06);padding:1px 5px;border-radius:4px;word-break:break-all}
</style>
</head>
<body>
<main>
<div class="mark">${readFileSync(join(client, "public", "icon.svg"), "utf8")}</div>
<h1>Condensate</h1>
<p class="tag">Games made by your friends.</p>
<a class="btn" id="primary" href="${options[0]?.href ?? "#"}">${options[0]?.button ?? "No downloads yet"}</a>
<p class="more" id="more"></p>
${help.length ? `<details><summary>Install help</summary>${help.join("")}</details>` : ""}
</main>
<script>
const options = ${JSON.stringify(options)};
const ua = navigator.userAgent;
const pick = (/Android/.test(ua) && options.find((o) => o.id === "android")) || (/Linux/.test(ua) && !/Android/.test(ua) && options.find((o) => o.id === "linux")) || options[0];
if (pick) {
  const primary = document.getElementById("primary");
  primary.href = pick.href;
  primary.textContent = pick.button;
}
document.getElementById("more").innerHTML = ["v${version}", ...options.filter((o) => o !== pick).map((o) => '<a href="' + o.href + '">' + o.label + "</a>")].join('<span class="sep">·</span>');
</script>
</body>
</html>
`;
}

/** A .zip of `root/folder`, with paths starting at `folder` (so it unpacks into a Godot project as is). */
function zipFolder(root, folder) {
  const files = [];
  const walk = (rel) => {
    for (const name of readdirSync(join(root, rel)).sort()) {
      const path = `${rel}/${name}`;
      if (statSync(join(root, path)).isDirectory()) walk(path);
      else files.push(path);
    }
  };
  walk(folder);
  const parts = [];
  const central = [];
  let offset = 0;
  const DOS_DATE = (1 << 5) | 1; // 1980-01-01, so the zip is the same for the same files
  for (const path of files) {
    const data = readFileSync(join(root, path));
    const packed = deflateRawSync(data);
    const name = Buffer.from(path);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt16LE(DOS_DATE, 14);
    entry.writeUInt32LE(crc32(data), 16);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    parts.push(local, name, packed);
    central.push(entry, name);
    offset += local.length + name.length + packed.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, dir, end]);
}

/** Run a shell script (one command per array entry) on the deploy host; returns its stdout. */
function ssh(lines, opts) {
  const res = spawnSync("ssh", [host, lines.join("; ")], { ...opts, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`remote command failed (exit ${res.status}): ${lines.at(-1)}`);
  return res.stdout ?? "";
}

/** Copy the source tree (no build output) to ~/condensate on the deploy host. */
function syncSource() {
  console.log(`Syncing source to ${host}...`);
  const excludes = ["target", "node_modules", ".git", "dist", "binaries", "data"].flatMap((e) => ["--exclude", e]);
  return new Promise((resolve, reject) => {
    const tar = spawn("tar", [...excludes, "-czf", "-", "."], { cwd: repo, stdio: ["ignore", "pipe", "inherit"] });
    const remote = spawn("ssh", [host, "mkdir -p ~/condensate && tar -xzf - -C ~/condensate"], { stdio: ["pipe", "inherit", "inherit"] });
    tar.stdout.pipe(remote.stdin);
    tar.on("error", reject);
    remote.on("error", reject);
    remote.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`source sync failed (exit ${code})`))));
  });
}
