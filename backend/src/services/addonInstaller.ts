import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db } from '../database/connection';
import { getServerRoot } from '../files/fileManager';
import { resolveServerPath } from '../files/pathSafety';

const KEY = 'settings:insane:addon-installer';
const MAX = 32 * 1024 * 1024;
export async function addonInstallerEnabled(): Promise<boolean> {
    const row = await db.queryOne<{value:string}>('SELECT value FROM settings WHERE `key` = ?', [KEY]);
    return row?.value === '1';
}
export async function setAddonInstallerEnabled(enabled: boolean): Promise<void> {
    const row = await db.queryOne('SELECT id FROM settings WHERE `key` = ?', [KEY]);
    if (row) await db.execute('UPDATE settings SET value = ? WHERE `key` = ?', [enabled ? '1' : '0', KEY]);
    else await db.execute('INSERT INTO settings (`key`, value) VALUES (?, ?)', [KEY, enabled ? '1' : '0']);
}
const UA = 'INSANE_PANEL/1.0 (https://github.com/insaneprinceyt/INSANE_PANEL)';
const loaders: Record<string, {kind:string; loader:string}> = {
    paper:{kind:'plugin',loader:'paper'}, purpur:{kind:'plugin',loader:'purpur'},
    spigot:{kind:'plugin',loader:'spigot'}, folia:{kind:'plugin',loader:'folia'},
    fabric:{kind:'mod',loader:'fabric'}, forge:{kind:'mod',loader:'forge'}, neoforge:{kind:'mod',loader:'neoforge'}
};
export async function addonTarget(server:any) {
    const target = loaders[String(server.software_type || '').toLowerCase()];
    if (!target) throw new Error('This server software does not support this installer.');
    const row = await db.queryOne<{version:string}>(
        "SELECT COALESCE(sv.variable_value, ev.default_value) AS version FROM egg_variables ev LEFT JOIN server_variables sv ON sv.variable_id = ev.id AND sv.server_id = ? WHERE ev.egg_id = ? AND ev.env_variable = 'MINECRAFT_VERSION'",
        [server.id, server.egg_id]
    );
    const version = String(row?.version || '');
    if (!/^\d+\.\d+(?:\.\d+)?$/.test(version)) throw new Error('Set an exact Minecraft version in Startup first (not latest).');
    return {...target,version};
}
async function api(route:string, params?:Record<string,string>):Promise<any> {
    const url = new URL('https://api.modrinth.com/v2/' + route);
    for (const [key,val] of Object.entries(params || {})) url.searchParams.set(key,val);
    const res = await fetch(url,{headers:{'User-Agent':UA,Accept:'application/json'},redirect:'error',signal:AbortSignal.timeout(12000)});
    if (!res.ok) throw new Error('Modrinth request failed ('+res.status+').');
    return res.json();
}
function validId(value:string):string {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw new Error('Invalid project or version ID.');
    return value;
}
export async function searchAddons(server:any, query:string) {
    const t = await addonTarget(server);
    const facets = [[ 'project_type:'+t.kind ],['versions:'+t.version],['categories:'+t.loader],['server_side:required','server_side:optional']];
    const result = await api('search',{query:query.slice(0,100),limit:'20',facets:JSON.stringify(facets)});
    return {target:t, hits:(result.hits || []).map((h:any)=>({id:h.project_id,title:h.title,description:h.description,slug:h.slug}))};
}
export async function addonVersions(server:any, project:string) {
    const t = await addonTarget(server);
    const p = await api('project/'+validId(project));
    if (p.project_type !== t.kind || !['required','optional'].includes(p.server_side)) throw new Error('Incompatible project type or server support.');
    const list = await api('project/'+validId(project)+'/version',{loaders:JSON.stringify([t.loader]),game_versions:JSON.stringify([t.version])});
    return list.filter((v:any)=>v.game_versions?.includes(t.version)&&v.loaders?.includes(t.loader)&&v.files?.some((f:any)=>/\.jar$/i.test(f.filename))).slice(0,30).map((v:any)=>({id:v.id,name:v.name,version:v.version_number,dependencies:v.dependencies||[]}));
}
export async function installAddon(server:any, project:string, version:string) {
    const t = await addonTarget(server);
    const versions = await addonVersions(server,project);
    if (!versions.some((v:any)=>v.id===version)) throw new Error('Selected version is not compatible with this server.');
    const v = await api('version/'+validId(version));
    if (v.project_id!==project || !v.game_versions?.includes(t.version) || !v.loaders?.includes(t.loader)) throw new Error('Version mismatch.');
    if (v.dependencies?.some((d:any)=>d.dependency_type==='required')) throw new Error('This version declares required dependencies. Choose a standalone version or install it and its dependencies manually.');
    const file = v.files?.find((f:any)=>f.primary && /\.jar$/i.test(f.filename)) || v.files?.find((f:any)=>/\.jar$/i.test(f.filename));
    if (!file || !/^[a-zA-Z0-9][a-zA-Z0-9._+ -]{0,180}\.jar$/i.test(file.filename) || !/^[a-f0-9]{128}$/i.test(file.hashes?.sha512 || '') || !Number.isSafeInteger(file.size) || file.size < 1 || file.size > MAX) throw new Error('Invalid or oversized JAR.');
    const url = new URL(file.url);
    if (url.protocol!=='https:' || url.hostname!=='cdn.modrinth.com' || url.port || url.username || url.password) throw new Error('Unapproved download host.');
    const response = await fetch(url,{redirect:'error',signal:AbortSignal.timeout(45000),headers:{'User-Agent':UA}});
    if (!response.ok || !response.body) throw new Error('Download failed.');
    const reader=response.body.getReader(); const chunks:Buffer[]=[]; let size=0;
    try { while (true) { const {done,value}=await reader.read(); if(done)break; size+=value.byteLength; if(size>MAX || size>file.size)throw new Error('Download exceeds size limit.'); chunks.push(Buffer.from(value)); } } finally { await reader.cancel().catch(()=>{}); }
    const data=Buffer.concat(chunks);
    if(size!==file.size || crypto.createHash('sha512').update(data).digest('hex')!==file.hashes.sha512.toLowerCase()) throw new Error('Download checksum mismatch.');
    if(data.subarray(0,4).toString('hex')!=='504b0304') throw new Error('Not a JAR archive.');
    const root=getServerRoot(server.uuid);
    const dir=t.kind==='mod'?'mods':'plugins';
    const dest=resolveServerPath(root,'/'+dir,false);
    fs.mkdirSync(dest,{recursive:true});
    if(fs.lstatSync(path.join(root,dir)).isSymbolicLink())throw new Error('Symlink directories are not supported.');
    const filename=resolveServerPath(root,'/'+dir+'/'+file.filename,false);
    fs.writeFileSync(filename,data,{flag:'wx',mode:0o600});
    return {filename:file.filename,directory:dir};
}
