/* Prepara electron/app/ con la versión actual de la app web.
   - Copia los archivos de la app (incluida la conexión a la nube).
   - Descarga las librerías externas a app/vendor/ para que el programa
     abra aunque no haya internet, y cambia index.html para usarlas.
   Uso: node preparar.js   (lo llama "npm run preparar") */

const fs = require('fs');
const path = require('path');

const RAIZ = path.join(__dirname, '..');
const DEST = path.join(__dirname, 'app');
const VENDOR = path.join(DEST, 'vendor');

const ARCHIVOS = ['index.html', 'app.js', 'styles.css', 'assets.js', 'config-nube.js',
  'logo.png', 'favicon.png', 'favicon.ico', 'manifest.json'];

(async () => {
  fs.rmSync(DEST, { recursive: true, force: true });
  fs.mkdirSync(VENDOR, { recursive: true });
  for (const f of ARCHIVOS) fs.copyFileSync(path.join(RAIZ, f), path.join(DEST, f));
  fs.mkdirSync(path.join(__dirname, 'build'), { recursive: true });
  fs.copyFileSync(path.join(RAIZ, 'favicon.ico'), path.join(__dirname, 'build', 'icon.ico'));

  let html = fs.readFileSync(path.join(DEST, 'index.html'), 'utf8');
  // Scripts de CDN con versión fija → copia local
  const scripts = [...html.matchAll(/<script src="(https:\/\/[^"]+)"><\/script>/g)].map(m => m[1]);
  for (const url of scripts) {
    const nombre = url.split('/').slice(-1)[0].replace(/[^\w.-]/g, '');
    const r = await fetch(url);
    if (!r.ok) throw new Error('No se pudo descargar ' + url + ' (' + r.status + ')');
    fs.writeFileSync(path.join(VENDOR, nombre), Buffer.from(await r.arrayBuffer()));
    html = html.replace(url, 'vendor/' + nombre);
    console.log('  librería local:', nombre);
  }
  // Copia local del programa: el respaldo más reciente de backup/ (con fotos
  // incluidas si existe esa versión). backup/ no está en git: tiene datos personales.
  const dirBackup = path.join(RAIZ, 'backup');
  const respaldos = fs.existsSync(dirBackup)
    ? fs.readdirSync(dirBackup).filter(f => /^respaldo_.*\.json$/.test(f)).sort()
    : [];
  const elegido = respaldos.filter(f => f.includes('con-fotos')).pop() || respaldos.pop();
  if (elegido) {
    fs.copyFileSync(path.join(dirBackup, elegido), path.join(DEST, 'respaldo-inicial.json'));
    console.log('  copia local incluida:', elegido);
  } else {
    console.log('  (sin respaldo en backup/: la copia local empezará vacía)');
  }

  // Archivos que solo existen en la carpeta de desarrollo (modo local antiguo)
  html = html.replace(/\s*<script src="(fotos|datos|planillas_extra)\.js"><\/script>/g, '');
  fs.writeFileSync(path.join(DEST, 'index.html'), html);
  console.log('Listo: electron/app preparado con', ARCHIVOS.length, 'archivos y', scripts.length, 'librerías.');
})().catch(e => { console.error(e.message); process.exit(1); });
