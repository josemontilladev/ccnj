/* Ventana principal de la aplicación de escritorio (Electron)
   Sistema de Membresía — Confraternidad Cristiana Nueva Jerusalén

   La app se sirve con un protocolo propio (app://membresia/) en lugar de
   file://, así se comporta igual que en la web: guarda la sesión, la copia
   local de los datos (IndexedDB) y puede llamar a /api/… como si fuera el
   mismo sitio. Las llamadas a /api/ (lectura de planillas con IA) se
   reenvían al servidor publicado en Vercel. */

const { app, BrowserWindow, protocol, net, shell } = require('electron');
const path = require('path');
const fs = require('fs');

const SERVIDOR_API = 'https://membresia-ccnj.vercel.app';
const CARPETA_APP = path.join(__dirname, 'app');

// El nombre del programa lleva tilde ("Membresía") y Electron lo pone en el
// User-Agent: las cabeceras solo admiten ASCII y todas las peticiones fallarían.
app.userAgentFallback = app.userAgentFallback.replace(/[^\x20-\x7e]/g, 'i');

protocol.registerSchemesAsPrivileged([{
  scheme: 'app',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
}]);

const TIPOS = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png',
  '.ico': 'image/x-icon', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.woff2': 'font/woff2'
};

function registrarProtocolo() {
  protocol.handle('app', (req) => servir(req).catch((e) => {
    console.error('[app://]', req.method, req.url, e);
    return new Response('Error: ' + e.message, { status: 500 });
  }));
}

async function servir(req) {
  if (process.env.CFNJ_DEBUG) fs.appendFileSync(process.env.CFNJ_DEBUG, req.method + ' ' + req.url + '\n');
  const url = new URL(req.url);
  // Lectura de planillas y demás funciones del servidor: al sitio publicado
  if (url.pathname.startsWith('/api/')) {
    return net.fetch(SERVIDOR_API + url.pathname + url.search, {
      method: req.method,
      headers: req.headers,
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : req.body,
      duplex: 'half'
    });
  }
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const archivo = path.normalize(path.join(CARPETA_APP, rel));
  if (!archivo.startsWith(CARPETA_APP) || !fs.existsSync(archivo) || fs.statSync(archivo).isDirectory()) {
    return new Response('No encontrado', { status: 404 });
  }
  return new Response(fs.readFileSync(archivo), {
    headers: { 'Content-Type': TIPOS[path.extname(archivo).toLowerCase()] || 'application/octet-stream' }
  });
}

function crearVentana() {
  const win = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 900,
    minHeight: 600,
    show: false,
    backgroundColor: '#f5f7fa',
    icon: path.join(__dirname, 'build', 'icon.ico'),
    autoHideMenuBar: true,
    title: 'Membresía CFNJ',
    webPreferences: { contextIsolation: true }
  });
  win.once('ready-to-show', () => { win.maximize(); win.show(); });
  // Enlaces externos (WhatsApp, Canva…) en el navegador del sistema
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:|^mailto:|^whatsapp:/.test(url)) { shell.openExternal(url); return { action: 'deny' }; }
    return { action: 'allow' }; // ventanas de impresión de la propia app
  });
  win.loadURL('app://membresia/index.html');
}

// Una sola ventana: si se abre otra vez, enfoca la que ya está abierta
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const w = BrowserWindow.getAllWindows()[0];
    if (w) { if (w.isMinimized()) w.restore(); w.focus(); }
  });
  app.whenReady().then(() => {
    registrarProtocolo();
    // Solo para pruebas automáticas: guarda las descargas sin preguntar.
    // Normalmente Windows muestra "Guardar como" para elegir dónde guardar.
    if (process.env.CFNJ_DESCARGAS) {
      require('electron').session.defaultSession.on('will-download', (_e, item) => {
        item.setSavePath(path.join(process.env.CFNJ_DESCARGAS, item.getFilename()));
      });
    }
    crearVentana();
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) crearVentana();
});
