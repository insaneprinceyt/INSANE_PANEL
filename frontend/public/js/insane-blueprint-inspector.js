"use strict";
function inspectBlueprintZip(buffer) {
    const view = new DataView(buffer), size = view.byteLength;
    if (size < 22 || size > 32 * 1024 * 1024) throw new Error("Select a ZIP-format .blueprint file up to 32 MiB.");
    let end = -1;
    for (let p = size - 22; p >= Math.max(0, size - 65557); p--) {
        if (view.getUint32(p,true) === 0x06054b50 && p + 22 + view.getUint16(p+20,true) === size) { end = p; break; }
    }
    if (end < 0) throw new Error("ZIP directory not found.");
    const count = view.getUint16(end+10,true), length = view.getUint32(end+12,true);
    let pos = view.getUint32(end+16,true);
    if (view.getUint16(end+4,true) || view.getUint16(end+6,true) || count !== view.getUint16(end+8,true) || count > 5000 || pos + length !== end) throw new Error("Unsupported ZIP layout (split, ZIP64 or too many entries).");
    const names = [], seen = new Set();
    for (let i=0;i<count;i++) {
        if (pos+46 > end || view.getUint32(pos,true)!==0x02014b50) throw new Error("Invalid ZIP directory.");
        const n=view.getUint16(pos+28,true), extra=view.getUint16(pos+30,true), comment=view.getUint16(pos+32,true), next=pos+46+n+extra+comment;
        if (!n || n>1024 || next>end) throw new Error("Invalid ZIP entry.");
        const name=String.fromCharCode(...new Uint8Array(buffer,pos+46,n)).replace(/^\.\//,"");
        if (/[\x00-\x1f\x7f\\]/.test(name) || /^(?:\/|[A-Za-z]:)/.test(name) || name.split("/").includes("..") || seen.has(name)) throw new Error("Unsafe or duplicate archive path.");
        seen.add(name); names.push(name); pos=next;
    }
    if(pos!==end || !seen.has("conf.yml")) throw new Error("Not a recognized Blueprint package: root conf.yml missing or directory invalid.");
    return {count,php:names.filter(n=>/\.php$/i.test(n)).length,scripts:names.filter(n=>/\.sh$/i.test(n)).length,components:names.filter(n=>/\.(?:tsx|jsx|blade\.php)$/i.test(n)).length,examples:names.slice(0,30)};
}
(function () {
    const input = document.getElementById("blueprint-package");
    const button = document.getElementById("blueprint-inspect");
    const output = document.getElementById("blueprint-report");
    if (!input || !button || !output) return;
    button.addEventListener("click", async function () {
        const file = input.files && input.files[0];
        if (!file || !/\.blueprint$/i.test(file.name)) { output.textContent = "Select a .blueprint package."; return; }
        if (file.size > 32 * 1024 * 1024) { output.textContent = "Package exceeds 32 MiB."; return; }
        button.disabled = true;
        output.textContent = "Inspecting archive directory locally...";
        try {
            const r = inspectBlueprintZip(await file.arrayBuffer());
            output.textContent = [
                "Recognized Blueprint ZIP directory (not installed): " + file.name,
                "Root conf.yml listed; contents not parsed or verified.",
                "Archive entries: " + r.count,
                "PHP files: " + r.php + " | Shell scripts: " + r.scripts + " | UI components/templates: " + r.components,
                "Compatibility: requires a native INSANE_PANEL port; not executable on this Node.js panel.",
                "First " + r.examples.length + " archive paths (non-ASCII names may display incorrectly):",
                ...r.examples
            ].join("\n");
        } catch (err) { output.textContent = err instanceof Error ? err.message : "Unable to inspect package."; }
        finally { button.disabled = false; }
    });
})();
