/*
 * firmar-pdf · lógica de la aplicación
 * Licencia: EUPL-1.2 o posterior.
 *
 * Es un script clásico, no un módulo: PDF.js se carga con import() cuando la
 * página está servida por HTTP(S). Si alguien abre index.html como archivo,
 * este código se ejecuta igualmente y puede explicar qué ocurre.
 *
 * Índice
 *   1. Configuración y estado
 *   2. Utilidades
 *   3. Abrir el documento
 *   4. Visor: páginas, zoom y reglas
 *   5. Sello: dibujar, mover, redimensionar
 *   6. Texto del sello
 *   7. Coordenadas para AutoFirma
 *   8. Firma con AutoFirma
 *   9. Estados y mensajes
 *  10. Recorrido del documento (sección animada)
 *  11. Arranque
 */
(() => {
  'use strict';

  // ======================================================================
  // 1. Configuración y estado
  // ======================================================================

  const MAX_FILE_BYTES = 50 * 1024 * 1024;
  const DOWNLOAD_URL = 'https://firmaelectronica.gob.es/descargas';
  const PT_PER_MM = 72 / 25.4;
  const CSS_PX_PER_PT = 96 / 72;            // zoom del 100 %
  const ZOOM_MIN = 0.25 * CSS_PX_PER_PT;
  const ZOOM_MAX = 4 * CSS_PX_PER_PT;
  const MAX_CANVAS_PIXELS = 16_000_000;     // límite prudente de memoria
  const SEAL_DEFAULT = { w: 220, h: 64 };   // puntos PDF
  const SEAL_MIN = { w: 62, h: 25 };        // unos 22 × 9 mm
  const SEAL_MARGIN = 40;
  const DEFAULT_SEAL_TEXT = 'Firmado por {nombre}\nFecha: {fecha}';
  const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';
  const JOURNEY_CYCLE_MS = 16000;           // una vuelta completa del recorrido
  const JOURNEY_BEATS = [0, 0.17, 0.4, 0.72]; // fracción de la vuelta en que empieza cada paso

  const $ = (id) => document.getElementById(id);

  const state = {
    pdfjs: null,
    doc: null,        // { bytes, name, pdf, pageCount, mediaBoxes }
    page: 1,
    pageSize: null,   // tamaño visible de la página actual, en puntos (giro aplicado)
    scale: 1,         // píxeles CSS por punto PDF
    fit: 'width',     // 'width' | 'page' | null (zoom manual)
    // Sello en puntos, sobre la página tal como se ve, con origen arriba a la izquierda
    seal: null,       // { page, x, y, w, h }
    signing: null,    // operación de firma en curso
    resultUrl: null,
  };

  // ======================================================================
  // 2. Utilidades
  // ======================================================================

  const clamp = (value, min, max) => Math.min(Math.max(min, max), Math.max(min, value));
  const isVisibleMode = () => document.querySelector('input[name="mode"]:checked').value === 'visible';
  const toMm = (points) => Math.round(points / PT_PER_MM);

  function showError(element, message) {
    element.textContent = message || '';
    element.hidden = !message;
  }

  function formatBytes(bytes) {
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    return `${(bytes / 1024 / 1024).toLocaleString('es-ES', { maximumFractionDigits: 1 })} MB`;
  }

  /** Convierte bytes a Base64 por bloques, para no desbordar la pila con archivos grandes. */
  function bytesToBase64(bytes) {
    const CHUNK = 0x8000;
    const parts = [];
    for (let i = 0; i < bytes.length; i += CHUNK) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK)));
    }
    return btoa(parts.join(''));
  }

  function base64ToBytes(base64) {
    const binary = atob(base64.replace(/\s/g, ''));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  /** La cabecera %PDF- puede ir precedida de algunos bytes: se busca en el primer KB. */
  function looksLikePdf(bytes) {
    return String.fromCharCode.apply(null, bytes.subarray(0, 1024)).includes('%PDF-');
  }

  // ======================================================================
  // 3. Abrir el documento
  // ======================================================================

  function openErrorElement() {
    return state.doc ? $('changeError') : $('openError');
  }

  async function openFile(file) {
    if (!file || state.signing) return;
    const errorElement = openErrorElement();
    showError(errorElement, '');

    const isPdfType = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
    if (!isPdfType) {
      showError(errorElement, `«${file.name}» no es un PDF. Elige un archivo terminado en .pdf.`);
      return;
    }
    if (file.size === 0) {
      showError(errorElement, `«${file.name}» está vacío. Elige otra copia del documento.`);
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      showError(errorElement, `«${file.name}» ocupa ${formatBytes(file.size)} y el máximo es ${formatBytes(MAX_FILE_BYTES)}. Reduce su tamaño y vuelve a abrirlo.`);
      return;
    }
    try {
      await openBytes(new Uint8Array(await file.arrayBuffer()), file.name);
    } catch (error) {
      console.error(error);
      showError(errorElement, describeOpenError(error, file.name));
    }
  }

  function describeOpenError(error, name) {
    if (error?.name === 'PasswordException') {
      return `«${name}» está protegido con contraseña. Guarda una copia sin contraseña y ábrela aquí.`;
    }
    if (error?.name === 'NotAPdf' || error?.name === 'InvalidPDFException') {
      return `«${name}» está dañado o no es un PDF de verdad. Prueba con otra copia.`;
    }
    if (error?.name === 'NotReadableError') {
      return `El navegador no ha podido leer «${name}». Comprueba que sigue en su carpeta y que otro programa no lo bloquea.`;
    }
    return `No se ha podido abrir «${name}». Recarga la página y prueba otra vez.`;
  }

  async function openBytes(bytes, name) {
    if (!looksLikePdf(bytes)) {
      throw Object.assign(new Error('Falta la cabecera %PDF-'), { name: 'NotAPdf' });
    }
    // PDF.js transfiere el búfer a su worker: se le entrega una copia y los
    // bytes originales quedan intactos para AutoFirma.
    const task = state.pdfjs.getDocument({ data: bytes.slice(), isEvalSupported: false });
    const pdf = await task.promise;
    const mediaBoxes = await readMediaBoxes(bytes);

    if (state.doc) state.doc.pdf.loadingTask.destroy();
    state.doc = { bytes, name, pdf, pageCount: pdf.numPages, mediaBoxes };
    state.page = 1;
    state.fit = 'width';
    state.seal = null;
    clearResult();

    $('docName').textContent = name;
    $('docName').title = name;
    $('docMeta').textContent = `${pdf.numPages} ${pdf.numPages === 1 ? 'página' : 'páginas'}, ${formatBytes(bytes.length)}`;
    $('pageInput').max = pdf.numPages;
    $('pageTotal').textContent = `de ${pdf.numPages}`;

    document.body.dataset.view = 'document';
    $('dropzone').hidden = true;
    $('intro').hidden = true;
    $('sheet').hidden = false;
    $('viewerBar').hidden = false;
    $('workflow').hidden = false;

    await showPage(1);
    updateInterface();
  }

  /**
   * pdf-lib lee el MediaBox de cada página, que hace falta para deshacer el
   * giro que aplica AutoFirma (ver sección 7). Si no puede leer el documento
   * se usará la caja visible que informa PDF.js.
   */
  async function readMediaBoxes(bytes) {
    try {
      const pdf = await window.PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
      return pdf.getPages().map((page) => {
        const { x, y, width, height } = page.getMediaBox();
        return { left: Math.min(x, x + width), bottom: Math.min(y, y + height), right: Math.max(x, x + width), top: Math.max(y, y + height) };
      });
    } catch (error) {
      console.warn('pdf-lib no ha podido leer las dimensiones; se usa la caja visible.', error);
      return null;
    }
  }

  /** Documento de prueba generado en el navegador, para probar AutoFirma sin riesgo. */
  async function openSample() {
    if (state.signing) return;
    const errorElement = openErrorElement();
    showError(errorElement, '');
    try {
      const { PDFDocument, StandardFonts, rgb } = window.PDFLib;
      const pdf = await PDFDocument.create();
      const regular = await pdf.embedFont(StandardFonts.Helvetica);
      const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
      const ink = rgb(0.09, 0.14, 0.12);
      const pages = [
        ['Documento de ejemplo', [
          'Este PDF sirve para comprobar que AutoFirma funciona en tu equipo.',
          'No tiene valor legal y puedes borrarlo después.',
          '',
          'Pasa a la página 2 para colocar el sello.',
        ]],
        ['Espacio para la firma', [
          'Dibuja un recuadro donde quieras que aparezca el sello.',
          'Puedes moverlo y cambiar su tamaño antes de firmar.',
        ]],
      ];
      pages.forEach(([title, lines], index) => {
        const page = pdf.addPage([595.28, 841.89]);
        page.drawText(title, { x: 72, y: 742, size: 22, font: bold, color: ink });
        lines.forEach((line, i) => page.drawText(line, { x: 72, y: 700 - i * 20, size: 12, font: regular, color: ink }));
        page.drawText(`Página ${index + 1} de ${pages.length}`, { x: 470, y: 40, size: 9, font: regular, color: ink });
      });
      await openBytes(await pdf.save(), 'documento-de-ejemplo.pdf');
    } catch (error) {
      console.error(error);
      showError(errorElement, 'No se ha podido crear el documento de ejemplo. Recarga la página y prueba otra vez.');
    }
  }

  // ======================================================================
  // 4. Visor: páginas, zoom y reglas
  // ======================================================================

  let renderTask = null;
  let renderToken = 0;

  async function showPage(number) {
    const target = clamp(Math.round(number) || 1, 1, state.doc.pageCount);
    const doc = state.doc;
    const page = await doc.pdf.getPage(target);
    if (doc !== state.doc) return;
    const viewport = page.getViewport({ scale: 1 });
    state.page = target;
    state.pageSize = { width: viewport.width, height: viewport.height };
    if (state.fit) state.scale = scaleToFit(state.fit);
    layoutSheet();
    updateInterface();
    await renderPage();
  }

  function scaleToFit(mode) {
    const desk = $('desk');
    const style = getComputedStyle(desk);
    const width = desk.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const height = desk.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    const byWidth = width / state.pageSize.width;
    const scale = mode === 'page' ? Math.min(byWidth, height / state.pageSize.height) : Math.min(byWidth, 1.5 * CSS_PX_PER_PT);
    return clamp(scale, ZOOM_MIN / 2, ZOOM_MAX);
  }

  /** Ajusta el tamaño de la hoja al instante; el render nítido llega después. */
  function layoutSheet() {
    const sheet = $('sheet');
    sheet.style.width = `${state.pageSize.width * state.scale}px`;
    sheet.style.height = `${state.pageSize.height * state.scale}px`;
    drawSeal();
    drawRulers();
  }

  async function renderPage() {
    const token = ++renderToken;
    renderTask?.cancel();
    const { doc, page: number, scale } = state;
    const sheet = $('sheet');
    sheet.classList.add('is-rendering');
    try {
      const page = await doc.pdf.getPage(number);
      if (token !== renderToken) return;
      const viewport = page.getViewport({ scale });
      const density = Math.min(
        window.devicePixelRatio || 1,
        Math.sqrt(MAX_CANVAS_PIXELS / (viewport.width * viewport.height)),
      );
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(viewport.width * density));
      canvas.height = Math.max(1, Math.round(viewport.height * density));
      renderTask = page.render({
        canvas,
        viewport,
        transform: [canvas.width / viewport.width, 0, 0, canvas.height / viewport.height, 0, 0],
      });
      await renderTask.promise;
      if (token !== renderToken) return;
      const host = $('canvasHost');
      host.replaceChildren(canvas);
      host.setAttribute('aria-label', `Vista previa de la página ${number} de ${doc.pageCount}`);
      sheet.classList.remove('is-rendering');
    } catch (error) {
      if (error?.name === 'RenderingCancelledException' || token !== renderToken) return;
      console.error(error);
      sheet.classList.remove('is-rendering');
      $('canvasHost').replaceChildren();
      showError($('changeError'), `La página ${number} no se puede mostrar. El archivo puede estar dañado.`);
    }
  }

  /** Cambia el zoom manteniendo fijo el punto indicado (por defecto, el centro). */
  function setZoom(scale, anchor) {
    if (!state.doc) return;
    const desk = $('desk');
    const next = clamp(scale, ZOOM_MIN, ZOOM_MAX);
    const deskRect = desk.getBoundingClientRect();
    const point = anchor || { x: deskRect.left + desk.clientWidth / 2, y: deskRect.top + desk.clientHeight / 2 };
    const before = $('sheet').getBoundingClientRect();
    const px = (point.x - before.left) / before.width;
    const py = (point.y - before.top) / before.height;

    state.fit = null;
    state.scale = next;
    layoutSheet();

    const after = $('sheet').getBoundingClientRect();
    desk.scrollLeft += after.left + px * after.width - point.x;
    desk.scrollTop += after.top + py * after.height - point.y;
    drawRulers();
    updateInterface();
    scheduleRender();
  }

  let renderTimer = 0;
  function scheduleRender() {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(() => { if (state.doc) renderPage(); }, 120);
  }

  function setFit(mode) {
    state.fit = mode;
    state.scale = scaleToFit(mode);
    layoutSheet();
    updateInterface();
    scheduleRender();
  }

  /**
   * Reglas en milímetros. El cero coincide con la esquina superior izquierda de
   * la hoja y la banda azul muestra lo que ocupa el sello.
   */
  function drawRulers() {
    drawRuler($('rulerX'), true);
    drawRuler($('rulerY'), false);
  }

  function drawRuler(canvas, horizontal) {
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;
    const density = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * density);
    canvas.height = Math.round(height * density);
    const context = canvas.getContext('2d');
    context.scale(density, density);
    if (!state.doc || !state.pageSize) return;

    const length = horizontal ? width : height;
    const depth = horizontal ? height : width;
    const colors = getComputedStyle(document.documentElement);
    const sheet = $('sheet').getBoundingClientRect();
    const ruler = canvas.getBoundingClientRect();
    const origin = horizontal ? sheet.left - ruler.left : sheet.top - ruler.top;
    const pxPerMm = state.scale * PT_PER_MM;
    const pageMm = (horizontal ? state.pageSize.width : state.pageSize.height) / PT_PER_MM;

    if (state.seal && state.seal.page === state.page && isVisibleMode()) {
      const start = origin + (horizontal ? state.seal.x : state.seal.y) * state.scale;
      const size = (horizontal ? state.seal.w : state.seal.h) * state.scale;
      context.fillStyle = colors.getPropertyValue('--seal-band');
      if (horizontal) context.fillRect(start, 0, size, depth);
      else context.fillRect(0, start, depth, size);
    }

    // Separación entre rayas: la menor que siga siendo legible
    const step = [1, 2, 5, 10, 20, 50].find((mm) => mm * pxPerMm >= 5) || 100;
    const labelEvery = [10, 20, 50, 100].find((mm) => mm * pxPerMm >= 32) || 200;
    context.strokeStyle = colors.getPropertyValue('--ink-soft');
    context.fillStyle = colors.getPropertyValue('--ink-soft');
    context.font = `10px ${colors.getPropertyValue('--body')}`;
    context.textBaseline = 'top';
    context.lineWidth = 1;
    context.beginPath();
    for (let mm = 0; mm <= pageMm; mm += step) {
      const position = origin + mm * pxPerMm;
      if (position < -40 || position > length + 40) continue;
      const size = mm % labelEvery === 0 ? 10 : mm % (step * 5) === 0 ? 7 : 4;
      const crisp = Math.round(position) + 0.5;
      if (horizontal) { context.moveTo(crisp, depth); context.lineTo(crisp, depth - size); }
      else { context.moveTo(depth, crisp); context.lineTo(depth - size, crisp); }
      if (mm % labelEvery === 0) {
        if (horizontal) {
          context.fillText(String(mm), crisp + 3, 2);
        } else {
          context.save();
          context.translate(2, crisp - 3);
          context.rotate(-Math.PI / 2);
          context.fillText(String(mm), 0, 0);
          context.restore();
        }
      }
    }
    context.stroke();
  }

  // ======================================================================
  // 5. Sello: dibujar, mover, redimensionar
  // ======================================================================

  let sealElement = null;

  function createSealElement() {
    const element = document.createElement('div');
    element.className = 'seal';
    element.tabIndex = 0;
    element.setAttribute('role', 'group');
    element.setAttribute('aria-roledescription', 'recuadro del sello');
    const text = document.createElement('div');
    text.className = 'seal-text';
    element.append(text);
    for (const dir of ['nw', 'ne', 'sw', 'se']) {
      const handle = document.createElement('span');
      handle.className = 'handle';
      handle.dataset.dir = dir;
      element.append(handle);
    }
    element.addEventListener('keydown', onSealKeydown);
    return element;
  }

  /** Mantiene el sello dentro de la página y por encima del tamaño mínimo. */
  function constrainSeal(seal, size = state.pageSize) {
    seal.w = clamp(seal.w, Math.min(SEAL_MIN.w, size.width), size.width);
    seal.h = clamp(seal.h, Math.min(SEAL_MIN.h, size.height), size.height);
    seal.x = clamp(seal.x, 0, size.width - seal.w);
    seal.y = clamp(seal.y, 0, size.height - seal.h);
    return seal;
  }

  function drawSeal() {
    const { seal, scale } = state;
    const visible = isVisibleMode();
    $('overlay').classList.toggle('can-draw', visible && !state.signing);
    if (!seal || !visible || seal.page !== state.page) {
      sealElement?.remove();
      return;
    }
    if (!sealElement) sealElement = createSealElement();
    if (!sealElement.isConnected) $('overlay').append(sealElement);

    Object.assign(sealElement.style, {
      left: `${seal.x * scale}px`,
      top: `${seal.y * scale}px`,
      width: `${seal.w * scale}px`,
      height: `${seal.h * scale}px`,
    });
    const fitted = fitSealText(previewSealText(), seal.w, seal.h);
    const text = sealElement.querySelector('.seal-text');
    text.textContent = fitted.lines.join('\n');
    text.style.fontSize = `${fitted.size * scale}px`;
    text.style.lineHeight = `${fitted.size * scale}px`;
    text.style.padding = `${2 * scale}px`;
    sealElement.classList.toggle('is-overflowing', !fitted.fits);
    sealElement.setAttribute('aria-label',
      `Sello en la página ${seal.page}, a ${toMm(seal.x)} mm del borde izquierdo y ${toMm(seal.y)} mm del superior. `
      + `Mide ${toMm(seal.w)} por ${toMm(seal.h)} mm. Usa las flechas para moverlo y Alt con las flechas para cambiar su tamaño.`);
    showError($('sealFit'), fitted.fits ? '' : 'El texto no cabe en el sello. Agranda el recuadro o acorta el texto.');
  }

  /** Actualiza todo lo que depende de la posición del sello. */
  function sealChanged() {
    drawSeal();
    drawRulers();
    updateInterface();
  }

  /** Coordenadas del puntero en puntos de la página visible. */
  function pointerToPage(event) {
    const rect = $('sheet').getBoundingClientRect();
    return { x: (event.clientX - rect.left) / state.scale, y: (event.clientY - rect.top) / state.scale };
  }

  function onOverlayPointerDown(event) {
    if (event.button !== 0 || !state.doc || state.signing || !isVisibleMode()) return;
    const handle = event.target.closest('.handle');
    const onSeal = event.target.closest('.seal');
    const touch = event.pointerType === 'touch';
    const start = pointerToPage(event);

    if (onSeal) {
      event.preventDefault();
      sealElement.focus({ preventScroll: true });
      const origin = { ...state.seal };
      trackPointer(event, (point) => {
        const dx = point.x - start.x;
        const dy = point.y - start.y;
        if (handle) resizeSeal(origin, handle.dataset.dir, dx, dy);
        else constrainSeal(Object.assign(state.seal, { x: origin.x + dx, y: origin.y + dy }));
        sealChanged();
      });
      return;
    }

    // Con el dedo, arrastrar desplaza la página; un toque coloca el sello.
    // Si el gesto acaba en desplazamiento, el navegador envía pointercancel.
    if (touch) {
      const finish = (e) => {
        window.removeEventListener('pointerup', finish);
        window.removeEventListener('pointercancel', finish);
        const moved = Math.hypot(e.clientX - event.clientX, e.clientY - event.clientY);
        if (e.type === 'pointerup' && moved < 10) placeSealAt(start);
      };
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
      return;
    }

    event.preventDefault();
    let drawing = false;
    trackPointer(event, (point) => {
      if (!drawing && Math.hypot(point.x - start.x, point.y - start.y) * state.scale < 5) return;
      drawing = true;
      const x = clamp(Math.min(start.x, point.x), 0, state.pageSize.width);
      const y = clamp(Math.min(start.y, point.y), 0, state.pageSize.height);
      state.seal = {
        page: state.page,
        x,
        y,
        w: clamp(Math.max(start.x, point.x), 0, state.pageSize.width) - x,
        h: clamp(Math.max(start.y, point.y), 0, state.pageSize.height) - y,
      };
      sealChanged();
    }, () => {
      if (drawing) constrainSeal(state.seal);
      else placeSealAt(start);
      sealChanged();
      sealElement?.focus({ preventScroll: true });
    });
  }

  /** Sigue el puntero hasta que se suelta, aunque salga de la hoja. */
  function trackPointer(event, onMove, onEnd) {
    const overlay = $('overlay');
    const id = event.pointerId;
    overlay.setPointerCapture(id);
    const move = (e) => { if (e.pointerId === id) onMove(pointerToPage(e)); };
    const end = (e) => {
      if (e.pointerId !== id) return;
      overlay.removeEventListener('pointermove', move);
      overlay.removeEventListener('pointerup', end);
      overlay.removeEventListener('pointercancel', end);
      onEnd?.();
    };
    overlay.addEventListener('pointermove', move);
    overlay.addEventListener('pointerup', end);
    overlay.addEventListener('pointercancel', end);
  }

  function resizeSeal(origin, dir, dx, dy) {
    const { width, height } = state.pageSize;
    let left = origin.x;
    let top = origin.y;
    let right = origin.x + origin.w;
    let bottom = origin.y + origin.h;
    if (dir.includes('w')) left = clamp(left + dx, 0, right - SEAL_MIN.w);
    if (dir.includes('e')) right = clamp(right + dx, left + SEAL_MIN.w, width);
    if (dir.includes('n')) top = clamp(top + dy, 0, bottom - SEAL_MIN.h);
    if (dir.includes('s')) bottom = clamp(bottom + dy, top + SEAL_MIN.h, height);
    Object.assign(state.seal, { x: left, y: top, w: right - left, h: bottom - top });
  }

  function placeSealAt(point) {
    if (state.signing) return;
    const { w, h } = state.seal || SEAL_DEFAULT;
    state.seal = constrainSeal({ page: state.page, x: point.x - w / 2, y: point.y - h / 2, w, h });
    sealChanged();
  }

  async function placeSealAtEnd() {
    await showPage(state.doc.pageCount);
    const { w, h } = SEAL_DEFAULT;
    state.seal = constrainSeal({ page: state.page, x: SEAL_MARGIN, y: state.pageSize.height - SEAL_MARGIN - h, w, h });
    sealChanged();
    revealSeal();
  }

  function moveSealToCurrentPage() {
    state.seal = constrainSeal({ ...state.seal, page: state.page });
    sealChanged();
    revealSeal();
  }

  async function goToSeal() {
    if (state.seal.page !== state.page) await showPage(state.seal.page);
    revealSeal();
  }

  function revealSeal() {
    if (!sealElement?.isConnected) return;
    // Solo se desplaza la mesa, no la página web entera
    const desk = $('desk');
    const deskRect = desk.getBoundingClientRect();
    const rect = sealElement.getBoundingClientRect();
    desk.scrollLeft += rect.left + rect.width / 2 - (deskRect.left + desk.clientWidth / 2);
    desk.scrollTop += rect.top + rect.height / 2 - (deskRect.top + desk.clientHeight / 2);
    sealElement.focus({ preventScroll: true });
  }

  function onSealKeydown(event) {
    if (state.signing) return;
    const moves = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    if (moves[event.key]) {
      event.preventDefault();
      const step = (event.shiftKey ? 10 : 1) * PT_PER_MM;
      const [dx, dy] = moves[event.key].map((direction) => direction * step);
      if (event.altKey) resizeSeal({ ...state.seal }, 'se', dx, dy);
      else Object.assign(state.seal, { x: state.seal.x + dx, y: state.seal.y + dy });
      constrainSeal(state.seal);
      sealChanged();
    } else if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      state.seal = null;
      sealChanged();
      $('placeEnd').focus();
    }
  }

  function onExactInput() {
    if (!state.seal) return;
    const read = (id, fallback) => {
      const value = $(id).valueAsNumber;
      return Number.isFinite(value) ? value * PT_PER_MM : fallback;
    };
    const { seal } = state;
    constrainSeal(Object.assign(seal, {
      x: read('mmX', seal.x), y: read('mmY', seal.y), w: read('mmW', seal.w), h: read('mmH', seal.h),
    }));
    sealChanged();
  }

  // ======================================================================
  // 6. Texto del sello
  // ======================================================================

  /** Los $$ delimitan variables de AutoFirma: se evita que el usuario las escriba sin querer. */
  const cleanUserText = (text) => text.replace(/\${2,}/g, '$').replace(/[\u0000-\u0009\u000b-\u001f]/g, ' ');

  function sealTemplate() {
    const lines = [cleanUserText($('sealText').value.replace(/\r\n?/g, '\n')).trim()];
    if (!lines[0]) lines.pop();
    const reason = cleanUserText($('reason').value).trim();
    const place = cleanUserText($('place').value).trim();
    if (reason) lines.push(`Motivo: ${reason}`);
    if (place) lines.push(`Lugar: ${place}`);
    return lines.join('\n');
  }

  function fillTemplate(template, values) {
    return template.replace(/\{(nombre|fecha|hora)\}/gi, (_, key) => values[key.toLowerCase()]);
  }

  function previewSealText() {
    const now = new Date();
    return fillTemplate(sealTemplate(), {
      nombre: 'APELLIDO APELLIDO NOMBRE - 00000000T',
      fecha: now.toLocaleDateString('es-ES', { day: '2-digit', month: '2-digit', year: 'numeric' }),
      hora: now.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' }),
    });
  }

  function autofirmaSealText() {
    return fillTemplate(sealTemplate(), {
      nombre: '$$SUBJECTCN$$',
      fecha: '$$SIGNDATE=dd/MM/yyyy$$',
      hora: '$$SIGNDATE=HH:mm$$',
    });
  }

  const measureContext = document.createElement('canvas').getContext('2d');

  function wrapLine(line, maxWidth) {
    const output = [];
    let current = '';
    for (const word of line.split(' ')) {
      const candidate = current ? `${current} ${word}` : word;
      if (!current || measureContext.measureText(candidate).width <= maxWidth) current = candidate;
      else { output.push(current); current = word; }
    }
    output.push(current);
    return output;
  }

  /** Elige el mayor cuerpo de letra (4 a 12 pt) con el que el texto cabe en el sello. */
  function fitSealText(text, width, height) {
    const maxWidth = width - 4;
    const maxHeight = height - 4;
    let result;
    for (let size = 12; size >= 4; size -= 1) {
      measureContext.font = `${size}px Helvetica, Arial, sans-serif`;
      const lines = text.split('\n').flatMap((line) => wrapLine(line, maxWidth));
      const fits = lines.length * size <= maxHeight
        && lines.every((line) => measureContext.measureText(line).width <= maxWidth);
      result = { size, lines, fits };
      if (fits) break;
    }
    return result;
  }

  // ======================================================================
  // 7. Coordenadas para AutoFirma
  // ======================================================================

  /**
   * Convierte el sello (puntos sobre la página visible, origen arriba a la
   * izquierda) al rectángulo que espera AutoFirma (origen abajo a la izquierda,
   * puntos enteros).
   *
   * Paso 1. PDF.js lleva las esquinas al espacio propio del PDF, teniendo en
   *         cuenta giro, recorte (CropBox) y origen desplazado.
   * Paso 2. AutoFirma usa iText, que aplica por su cuenta el giro /Rotate de la
   *         página al rectángulo recibido (PdfStamperImp.addAnnotation). Para
   *         que el sello acabe donde se ha dibujado, se envía el rectángulo
   *         con esa transformación deshecha.
   */
  async function sealToSignatureRect(seal) {
    const page = await state.doc.pdf.getPage(seal.page);
    const viewport = page.getViewport({ scale: 1 });
    const [ax, ay] = viewport.convertToPdfPoint(seal.x, seal.y);
    const [bx, by] = viewport.convertToPdfPoint(seal.x + seal.w, seal.y + seal.h);
    const [viewLeft, viewBottom, viewRight, viewTop] = page.view;
    const media = state.doc.mediaBoxes?.[seal.page - 1]
      || { left: viewLeft, bottom: viewBottom, right: viewRight, top: viewTop };
    const rotation = ((page.rotate % 360) + 360) % 360;

    const undoRotation = (x, y) => {
      if (rotation === 90) return [y, media.right - x];
      if (rotation === 180) return [media.right - x, media.top - y];
      if (rotation === 270) return [media.top - y, x];
      return [x, y];
    };
    const [x1, y1] = undoRotation(ax, ay);
    const [x2, y2] = undoRotation(bx, by);
    return {
      page: seal.page,
      lowerLeftX: Math.round(Math.min(x1, x2)),
      lowerLeftY: Math.round(Math.min(y1, y2)),
      upperRightX: Math.round(Math.max(x1, x2)),
      upperRightY: Math.round(Math.max(y1, y2)),
    };
  }

  /**
   * AutoFirma lee los parámetros con java.util.Properties: una pareja
   * clave=valor por línea. Barras y saltos de línea del valor van escapados.
   * AutoScript codifica después el conjunto en Base64.
   */
  function toProperties(entries) {
    const escapeValue = (value) => String(value)
      .replace(/\\/g, '\\\\')
      .replace(/\n/g, '\\n')
      .replace(/^ /, '\\ ');
    return entries.map(([key, value]) => `${key}=${escapeValue(value)}`).join('\n');
  }

  async function buildExtraParams() {
    const entries = [['mode', 'implicit']];
    const reason = cleanUserText($('reason').value).trim();
    const place = cleanUserText($('place').value).trim();
    if (reason) entries.push(['signReason', reason]);
    if (place) entries.push(['signatureProductionCity', place]);

    // Sin coordenadas, AutoFirma genera una firma invisible.
    if (isVisibleMode()) {
      const rect = await sealToSignatureRect(state.seal);
      const { size } = fitSealText(previewSealText(), state.seal.w, state.seal.h);
      entries.push(
        ['signaturePage', rect.page],
        ['signaturePositionOnPageLowerLeftX', rect.lowerLeftX],
        ['signaturePositionOnPageLowerLeftY', rect.lowerLeftY],
        ['signaturePositionOnPageUpperRightX', rect.upperRightX],
        ['signaturePositionOnPageUpperRightY', rect.upperRightY],
        ['layer2Text', autofirmaSealText()],
        ['layer2FontFamily', 1],            // 1 = Helvetica
        ['layer2FontSize', size],
      );
    }
    return toProperties(entries);
  }

  // ======================================================================
  // 8. Firma con AutoFirma
  // ======================================================================

  let clientLoaded = false;
  let afirmaSocket = null;

  /**
   * Prepara AutoScript una sola vez. Así, al firmar un segundo documento, se
   * reutiliza la conexión si AutoFirma sigue abierta.
   */
  function loadAutofirmaClient() {
    if (clientLoaded) return;
    watchAutofirmaSocket();
    // Los avisos los muestra esta página; se desactivan los diálogos propios de AutoScript.
    window.SupportDialog.enableSupportDialog(false);
    window.AutoScript.setAppName('firmar-pdf');
    window.AutoScript.cargarAppAfirma();
    clientLoaded = true;
  }

  /**
   * AutoScript no avisa cuando consigue conectar. Se observa la apertura de su
   * WebSocket local para distinguir «abriendo AutoFirma» de «esperando tu
   * certificado». No se modifica ni se lee ningún mensaje.
   */
  function watchAutofirmaSocket() {
    const NativeWebSocket = window.WebSocket;
    window.WebSocket = class extends NativeWebSocket {
      constructor(url, ...rest) {
        super(url, ...rest);
        if (!String(url).startsWith('wss://127.0.0.1:')) return;
        this.addEventListener('open', () => {
          afirmaSocket = this;
          if (state.signing) setPhase('waiting');
        });
        this.addEventListener('close', () => {
          if (afirmaSocket === this) afirmaSocket = null;
        });
      }
    };
  }

  async function sign() {
    if (!state.doc || state.signing) return;

    if (window.AutoScript.isAndroid() || window.AutoScript.isIOS()) {
      showOutcome('mobile');
      return;
    }
    if (isVisibleMode() && !state.seal) {
      showOutcome('missingSeal');
      return;
    }

    clearResult();
    const operation = { settled: false, hintTimer: 0, fileName: signedFileName(state.doc.name) };
    state.signing = operation;
    setPhase('preparing');
    updateInterface();
    drawSeal();

    // Cada operación termina una sola vez, aunque AutoScript avise más tarde.
    const settle = (callback) => (...args) => {
      if (operation.settled) return;
      operation.settled = true;
      clearTimeout(operation.hintTimer);
      state.signing = null;
      callback(...args);
      drawSeal();
      updateInterface();
    };
    operation.succeed = settle((signedBase64) => finishSigned(signedBase64, operation.fileName));
    operation.fail = settle((type, message) => {
      console.error('AutoFirma:', type, message);
      const { outcome, detail } = classifyError(type, message);
      showOutcome(outcome, detail);
    });
    operation.cancel = settle(() => showOutcome('cancelled'));

    try {
      // Deja que se pinte el estado antes de codificar un archivo grande.
      await new Promise((resolve) => setTimeout(resolve, 30));
      const extraParams = await buildExtraParams();
      const dataBase64 = bytesToBase64(state.doc.bytes);
      loadAutofirmaClient();
      setPhase(afirmaSocket ? 'waiting' : 'opening');
      operation.hintTimer = setTimeout(() => {
        if (!operation.settled && !afirmaSocket) setPhase('stillOpening');
      }, 9000);
      window.AutoScript.sign(dataBase64, 'SHA256withRSA', 'PAdES', extraParams, operation.succeed, operation.fail);
    } catch (error) {
      operation.fail('PageError', error?.message || String(error));
    }
  }

  function cancelWaiting() {
    const operation = state.signing;
    if (!operation) return;
    const socket = afirmaSocket;
    afirmaSocket = null;
    operation.cancel();
    socket?.close();
  }

  /** Traduce los errores de AutoScript y AutoFirma a una situación concreta. */
  function classifyError(type, message) {
    const plain = String(message || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    const text = `${type} ${plain}`;
    const rules = [
      [/AOCancelledOperation|cancelad[ao] por el usuario/i, 'cancelled'],
      [/ApplicationNotFound|IOException|TimeoutException/i, 'notInstalled'],
      [/InterruptedException/i, 'closed'],
      [/OutOfMemory|MEMORY_ERROR|501005/i, 'tooLarge'],
      [/SAF_19|501001|ning[uú]n certificado|no se han encontrado certificados/i, 'noCertificate'],
      [/501003|PIN .*incorrecto/i, 'wrongPin'],
      [/SAF_45|PDF est[aá] certificado/i, 'certified'],
      [/SAF_43|contrase[nñ]a/i, 'password'],
      [/versi[oó]n .*(reciente|obsoleta|compatible|posterior)|obsoleta/i, 'outdated'],
    ];
    const outcome = rules.find(([pattern]) => pattern.test(text))?.[1] || 'unknown';
    const hideDetail = ['cancelled', 'notInstalled', 'closed'].includes(outcome);
    return { outcome, detail: hideDetail ? '' : plain };
  }

  function signedFileName(name) {
    const base = name.replace(/\.pdf$/i, '').trim() || 'documento';
    return `${base}-firmado.pdf`;
  }

  function finishSigned(signedBase64, fileName) {
    let bytes;
    try {
      bytes = base64ToBytes(signedBase64);
    } catch (error) {
      console.error(error);
    }
    if (!bytes || !looksLikePdf(bytes)) {
      showOutcome('badResult');
      return;
    }
    state.resultUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    const link = document.createElement('a');
    link.className = 'button primary';
    link.href = state.resultUrl;
    link.download = fileName;
    link.textContent = 'Descargar PDF firmado';
    showOutcome('signed', '', [link]);
    $('statusText').textContent = `${fileName}, ${formatBytes(bytes.length)}. Guárdalo antes de cerrar la página: aquí no se queda ninguna copia.`;
    link.focus({ preventScroll: true });
  }

  function clearResult() {
    if (state.resultUrl) URL.revokeObjectURL(state.resultUrl);
    state.resultUrl = null;
    $('status').hidden = true;
  }

  // ======================================================================
  // 9. Estados y mensajes
  // ======================================================================

  const PHASES = {
    preparing: ['Preparando el documento', 'Un momento.'],
    opening: ['Abriendo AutoFirma', 'Si el navegador pide permiso para abrir AutoFirma, acéptalo. Puede tardar unos segundos.'],
    stillOpening: ['AutoFirma aún no responde', 'Busca un aviso del navegador que pida abrir AutoFirma o acceder a aplicaciones de este dispositivo, y acéptalo. Se sigue intentando durante unos 30 segundos.'],
    waiting: ['Continúa en AutoFirma', 'Elige tu certificado en su ventana y escribe el PIN si te lo pide. Si no la ves, búscala en la barra de tareas.'],
  };

  const OUTCOMES = {
    signed: ['success', 'Documento firmado', ''],
    cancelled: ['neutral', 'Firma cancelada', 'El documento sigue abierto con el sello en su sitio. Puedes firmar cuando quieras.'],
    missingSeal: ['error', 'Falta colocar el sello', 'Dibuja el recuadro sobre la página o ponlo al pie de la última. Si prefieres no mostrar nada, elige «Invisible».'],
    notInstalled: ['error', 'AutoFirma no responde', 'Puede que no esté instalada o que el navegador haya bloqueado su apertura. Instálala desde el portal oficial, reinicia el navegador y vuelve a firmar.'],
    closed: ['error', 'AutoFirma se ha cerrado', 'Se cerró antes de terminar y el documento no se ha firmado. Vuelve a pulsar «Firmar con AutoFirma».'],
    noCertificate: ['error', 'No hay ningún certificado válido', 'Instala tu certificado en este equipo o conecta el lector con tu DNI electrónico. Comprueba también que no esté caducado.'],
    wrongPin: ['error', 'El PIN no es correcto', 'Vuelve a intentarlo con cuidado: tras varios fallos la tarjeta se bloquea.'],
    tooLarge: ['error', 'El documento es demasiado grande', 'AutoFirma no tiene memoria suficiente para firmarlo. Reduce el tamaño del PDF y ábrelo de nuevo.'],
    certified: ['error', 'Este PDF no admite más firmas', 'Quien lo creó lo certificó para impedir cambios. Pídele una versión que se pueda firmar.'],
    password: ['error', 'El PDF está protegido', 'Guarda una copia sin contraseña y ábrela aquí.'],
    outdated: ['error', 'Hay que actualizar AutoFirma', 'La versión instalada no es compatible. Descarga la última desde el portal oficial.'],
    badResult: ['error', 'La respuesta de AutoFirma no es un PDF', 'No se ha generado el documento firmado. Vuelve a intentarlo y, si se repite, actualiza AutoFirma.'],
    mobile: ['error', 'Para firmar hace falta un ordenador', 'Abre esta página en un equipo con Windows, macOS o Linux que tenga AutoFirma y tu certificado.'],
    unknown: ['error', 'AutoFirma no ha podido firmar', 'Vuelve a intentarlo. Si se repite, actualiza AutoFirma y comprueba que el PDF se abre bien en otro programa.'],
  };

  function renderStatus({ tone, busy, title, text, detail, actions }) {
    const box = $('status');
    box.hidden = false;
    box.dataset.tone = tone;
    box.dataset.busy = String(busy);
    $('statusTitle').textContent = title;
    $('statusText').textContent = text;
    $('statusDetail').textContent = detail ? `Mensaje de AutoFirma: ${detail}` : '';
    $('statusDetail').hidden = !detail;
    $('statusActions').replaceChildren(...actions);
    box.scrollIntoView({ block: 'nearest' });
  }

  function actionButton(label, onClick) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'button secondary small';
    button.textContent = label;
    button.addEventListener('click', onClick);
    return button;
  }

  function setPhase(phase) {
    const [title, text] = PHASES[phase];
    renderStatus({
      tone: 'neutral', busy: true, title, text,
      actions: phase === 'waiting' ? [actionButton('Cancelar', cancelWaiting)] : [],
    });
  }

  function showOutcome(outcome, detail = '', actions = []) {
    const [tone, title, text] = OUTCOMES[outcome];
    const buttons = [...actions];
    if (outcome === 'notInstalled' || outcome === 'outdated') {
      const link = document.createElement('a');
      link.className = 'button secondary small';
      link.href = DOWNLOAD_URL;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = 'Descargar AutoFirma';
      buttons.push(link);
    }
    if (outcome === 'missingSeal') buttons.push(actionButton('Ponerlo al pie de la última página', () => { clearResult(); placeSealAtEnd(); }));
    renderStatus({ tone, busy: false, title, text, detail, actions: buttons });
  }

  /** Refleja el estado en los controles. No cambia el estado. */
  function updateInterface() {
    if (!state.doc) return;
    const { seal, page, doc } = state;
    const signing = Boolean(state.signing);
    const visible = isVisibleMode();
    document.body.classList.toggle('is-signing', signing);

    // Visor
    if (document.activeElement !== $('pageInput')) $('pageInput').value = page;
    $('prevPage').disabled = page <= 1;
    $('nextPage').disabled = page >= doc.pageCount;
    $('zoomLevel').textContent = `${Math.round((state.scale / CSS_PX_PER_PT) * 100)} %`;
    $('zoomOut').disabled = state.scale <= ZOOM_MIN;
    $('zoomIn').disabled = state.scale >= ZOOM_MAX;
    $('zoomFit').textContent = state.fit === 'page' ? 'Ajustar al ancho' : 'Página entera';

    // Configuración
    $('settings').disabled = signing;
    $('signButton').disabled = signing;
    $('signButton').textContent = signing ? 'Firmando…' : state.resultUrl ? 'Firmar de nuevo' : 'Firmar con AutoFirma';
    $('pdfInput').disabled = signing;
    $('changeDoc').setAttribute('aria-disabled', String(signing));
    $('placement').hidden = !visible;
    $('sealTextField').hidden = !visible;
    $('modeHint').textContent = visible
      ? 'Se imprime un recuadro en la página con los datos de la firma.'
      : 'El documento se ve igual. La firma va dentro del archivo y tiene la misma validez.';

    // Colocación
    const elsewhere = Boolean(seal) && seal.page !== page;
    $('placementText').textContent = !seal
      ? 'Dibuja el recuadro del sello sobre la página.'
      : `Sello en la página ${seal.page}, de ${toMm(seal.w)} × ${toMm(seal.h)} mm.`;
    $('placeEnd').hidden = Boolean(seal);
    $('goToSeal').hidden = !elsewhere;
    $('moveSealHere').hidden = !elsewhere;
    $('exact').hidden = !seal || elsewhere;
    if (seal) {
      for (const [id, value] of [['mmX', seal.x], ['mmY', seal.y], ['mmW', seal.w], ['mmH', seal.h]]) {
        if (document.activeElement !== $(id)) $(id).value = toMm(value);
      }
    }

    // Pasos
    const current = signing || state.resultUrl || !visible || seal ? 3 : 2;
    document.querySelectorAll('.steps li').forEach((item) => {
      const step = Number(item.dataset.step);
      item.classList.toggle('is-done', step < current || Boolean(state.resultUrl));
      if (step === current) item.setAttribute('aria-current', 'step');
      else item.removeAttribute('aria-current');
    });
  }

  // ======================================================================
  // 10. Recorrido del documento (sección animada)
  // ======================================================================

  /*
   * Una vuelta dura JOURNEY_CYCLE_MS y se repite sin depender del scroll.
   * Cada paso de la lista tiene su momento en la escena:
   *   1. El navegador abre la hoja y la dibuja línea a línea.
   *   2. Un cursor arrastra el recuadro del sello y aparecen sus tiradores.
   *   3. La hoja viaja a AutoFirma: certificado, PIN, firma y marca de firmado.
   *   4. Vuelve firmada, aparece la descarga y la hoja se desvanece.
   * Aquí solo se calculan progresos de 0 a 1; styles.css decide cómo se ven.
   * Se anima mientras la escena está a la vista y no se ha pausado. Con
   * «reducir movimiento» se queda quieta en el final del viaje.
   */
  function setupJourney() {
    const section = $('recorrido');
    const scene = section.querySelector('.machine');
    const list = section.querySelector('.beats');
    const beats = [...list.children];
    const toggle = $('journeyToggle');
    const reducedMotion = window.matchMedia(REDUCED_MOTION);
    const sceneVars = styleWriter(scene);
    const listVars = styleWriter(list);
    const MARKER_CENTER = 14;  // px desde el borde superior de cada paso hasta el centro de su marcador
    let railStops = [0, 0.25, 0.5, 0.75, 1];
    let onScreen = false;
    let paused = false;
    let clock = 0;             // milisegundos dentro de la vuelta actual
    let lastTime = 0;
    let frame = 0;
    let activeBeat = null;     // así la primera llamada a setBeat siempre pinta

    // La curva base del diseño frena al llegar; los viajes arrancan y frenan suave.
    const easeOut = (x) => 1 - (1 - x) ** 5;  // equivale a cubic-bezier(0.22, 1, 0.36, 1)
    const easeInOut = (x) => (x < 0.5 ? 4 * x ** 3 : 1 - (2 - 2 * x) ** 3 / 2);
    const span = (t, from, to) => clamp((t - from) / (to - from), 0, 1);
    const enter = (t, from, to) => easeOut(span(t, from, to));
    const move = (t, from, to) => easeInOut(span(t, from, to));
    /** Aparece entre a y b, se mantiene y desaparece entre c y d. */
    const hold = (t, a, b, c, d) => enter(t, a, b) * (1 - enter(t, c, d));

    function setBeat(beat) {
      if (beat === activeBeat) return;
      beats.forEach((item, index) => {
        item.classList.toggle('is-done', index < beat);
        item.classList.toggle('is-active', index === beat);
      });
      activeBeat = beat;
    }

    /** t va de 0 a 1 a lo largo de una vuelta. */
    function paint(t) {
      // 1. Abrir
      sceneVars.set('--shown', hold(t, 0, 0.04, 0.95, 1));
      sceneVars.set('--render', 4 * span(t, 0.04, 0.15));
      // 2. Colocar el sello
      sceneVars.set('--cursor', hold(t, 0.17, 0.21, 0.33, 0.37));
      sceneVars.set('--drag', move(t, 0.22, 0.3));
      sceneVars.set('--handles', hold(t, 0.3, 0.32, 0.4, 0.42));
      // 3. Ida a AutoFirma y firma
      sceneVars.set('--travel', move(t, 0.42, 0.5) - move(t, 0.74, 0.82));
      sceneVars.set('--wire', hold(t, 0.41, 0.44, 0.8, 0.84));   // conexión abierta con AutoFirma
      sceneVars.set('--busy', hold(t, 0.44, 0.47, 0.76, 0.8));
      sceneVars.set('--dialog', hold(t, 0.51, 0.54, 0.61, 0.63));
      sceneVars.set('--pin', 4 * span(t, 0.545, 0.6));
      sceneVars.set('--signed', move(t, 0.63, 0.69));
      sceneVars.set('--check', enter(t, 0.69, 0.71));
      const ring = span(t, 0.69, 0.77);
      sceneVars.set('--ring', easeOut(ring));
      sceneVars.set('--ring-o', ring > 0 && ring < 1 ? 0.5 * (1 - ring) : 0);
      // 4. Vuelta y descarga
      sceneVars.set('--download', hold(t, 0.83, 0.86, 0.95, 1));

      let beat = 0;
      while (beat < JOURNEY_BEATS.length - 1 && t >= JOURNEY_BEATS[beat + 1]) beat += 1;
      setBeat(beat);
      const within = span(t, JOURNEY_BEATS[beat], JOURNEY_BEATS[beat + 1] ?? 1);
      listVars.set('--rail', railStops[beat] + (railStops[beat + 1] - railStops[beat]) * within);
      listVars.set('--rail-o', 1 - enter(t, 0.95, 1));
    }

    function paintAtRest() {
      sceneVars.clear();       // los valores de styles.css son el final del viaje
      listVars.clear();
      setBeat(-1);
    }

    // El raíl va del marcador del primer paso al final del último
    function measureRail() {
      const top = beats[0].offsetTop + MARKER_CENTER;
      const last = beats[beats.length - 1];
      const height = Math.max(1, last.offsetTop + last.offsetHeight - top);
      railStops = [...beats.map((item) => (item.offsetTop + MARKER_CENTER - top) / height), 1];
      list.style.setProperty('--rail-h', `${Math.round(height)}px`);
    }

    function tick(now) {
      // Al volver de otra pestaña sigue donde estaba, sin saltos
      clock = (clock + Math.min(100, now - (lastTime || now))) % JOURNEY_CYCLE_MS;
      lastTime = now;
      paint(clock / JOURNEY_CYCLE_MS);
      frame = requestAnimationFrame(tick);
    }

    function update() {
      const moving = !reducedMotion.matches;
      const run = moving && onScreen && !paused;
      toggle.hidden = !moving;
      if (run && !frame) {
        lastTime = 0;
        frame = requestAnimationFrame(tick);
      } else if (!run && frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
      if (!moving) paintAtRest();
      else if (!frame) paint(clock / JOURNEY_CYCLE_MS);
    }

    toggle.addEventListener('click', () => {
      paused = !paused;
      toggle.textContent = paused ? 'Reanudar animación' : 'Pausar animación';
      update();
    });
    // Empieza cuando se ve buena parte de la escena, para no perderse el principio
    new IntersectionObserver(([entry]) => {
      onScreen = entry.isIntersecting && entry.intersectionRatio >= 0.3;
      update();
    }, { threshold: [0, 0.3] }).observe(scene);
    new ResizeObserver(measureRail).observe(list);
    reducedMotion.addEventListener('change', update);
    measureRail();
    update();
  }

  /** Escribe variables CSS en un elemento solo cuando su valor cambia. */
  function styleWriter(element) {
    let written = {};
    return {
      set(name, value) {
        const text = value.toFixed(4);
        if (written[name] === text) return;
        written[name] = text;
        element.style.setProperty(name, text);
      },
      clear() {
        for (const name of Object.keys(written)) element.style.removeProperty(name);
        written = {};
      },
    };
  }

  // ======================================================================
  // 11. Arranque
  // ======================================================================

  function showEnvironmentBanner(title, paragraphs) {
    const banner = $('environmentBanner');
    const heading = document.createElement('h2');
    heading.textContent = title;
    banner.replaceChildren(heading, ...paragraphs.map((text) => {
      const p = document.createElement('p');
      p.textContent = text;
      return p;
    }));
    banner.hidden = false;
    $('pdfInput').disabled = true;
    $('openSample').disabled = true;
    document.querySelector('.dropzone .button').setAttribute('aria-disabled', 'true');
  }

  function bindEvents() {
    const input = $('pdfInput');
    input.addEventListener('change', () => {
      const [file] = input.files;
      input.value = '';
      openFile(file);
    });
    input.addEventListener('focus', () => document.body.classList.toggle('file-focus', input.matches(':focus-visible')));
    input.addEventListener('blur', () => document.body.classList.remove('file-focus'));
    $('openSample').addEventListener('click', openSample);

    // Arrastrar y soltar en cualquier punto de la ventana
    let dragDepth = 0;
    const hasFiles = (event) => [...(event.dataTransfer?.types || [])].includes('Files');
    window.addEventListener('dragenter', (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      dragDepth += 1;
      document.body.classList.add('is-dragging');
    });
    window.addEventListener('dragover', (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = state.signing ? 'none' : 'copy';
    });
    window.addEventListener('dragleave', (event) => {
      if (!hasFiles(event)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth) document.body.classList.remove('is-dragging');
    });
    window.addEventListener('drop', (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      dragDepth = 0;
      document.body.classList.remove('is-dragging');
      if (event.dataTransfer.files.length > 1) {
        showError(openErrorElement(), 'Suelta un solo PDF cada vez.');
        return;
      }
      openFile(event.dataTransfer.files[0]);
    });

    // Páginas y zoom
    $('prevPage').addEventListener('click', () => showPage(state.page - 1));
    $('nextPage').addEventListener('click', () => showPage(state.page + 1));
    $('pageInput').addEventListener('change', async (event) => {
      await showPage(event.target.valueAsNumber);
      event.target.value = state.page;
    });
    $('zoomIn').addEventListener('click', () => setZoom(state.scale * 1.25));
    $('zoomOut').addEventListener('click', () => setZoom(state.scale / 1.25));
    $('zoomFit').addEventListener('click', () => setFit(state.fit === 'page' ? 'width' : 'page'));
    $('desk').addEventListener('wheel', (event) => {
      if (!event.ctrlKey || !state.doc) return;
      event.preventDefault();
      setZoom(state.scale * Math.exp(-event.deltaY * 0.002), { x: event.clientX, y: event.clientY });
    }, { passive: false });
    let rulerFrame = 0;
    $('desk').addEventListener('scroll', () => {
      if (rulerFrame) return;
      rulerFrame = requestAnimationFrame(() => { rulerFrame = 0; drawRulers(); });
    }, { passive: true });
    new ResizeObserver(() => {
      if (!state.doc || !state.pageSize) return;
      if (state.fit) {
        const next = scaleToFit(state.fit);
        if (Math.abs(next - state.scale) > 0.001) {
          state.scale = next;
          layoutSheet();
          updateInterface();
          scheduleRender();
          return;
        }
      }
      drawRulers();
    }).observe($('desk'));
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', drawRulers);

    // Sello
    $('overlay').addEventListener('pointerdown', onOverlayPointerDown);
    $('placeEnd').addEventListener('click', placeSealAtEnd);
    $('goToSeal').addEventListener('click', goToSeal);
    $('moveSealHere').addEventListener('click', moveSealToCurrentPage);
    for (const id of ['mmX', 'mmY', 'mmW', 'mmH']) {
      $(id).addEventListener('change', onExactInput);
      $(id).addEventListener('blur', updateInterface);
    }
    for (const id of ['reason', 'place', 'sealText']) $(id).addEventListener('input', drawSeal);
    document.querySelectorAll('input[name="mode"]').forEach((radio) => radio.addEventListener('change', sealChanged));

    $('signButton').addEventListener('click', sign);
  }

  async function start() {
    $('sealText').value = DEFAULT_SEAL_TEXT;
    setupJourney();

    if (window.location.protocol === 'file:') {
      showEnvironmentBanner('Esta página necesita un servidor web', [
        'La has abierto como archivo y el navegador bloquea así el visor de PDF y la conexión con AutoFirma.',
        'Sirve la carpeta por HTTP, por ejemplo con el comando «npx http-server -p 8080», y entra en http://localhost:8080. El README lo explica paso a paso.',
      ]);
      return;
    }
    if (!window.PDFLib || !window.AutoScript) {
      showEnvironmentBanner('Faltan archivos de la aplicación', [
        'No se han cargado pdf-lib o AutoScript. Comprueba que la carpeta vendor está completa junto a index.html.',
      ]);
      return;
    }

    bindEvents();
    try {
      state.pdfjs = await import('./vendor/pdf.min.mjs');
      state.pdfjs.GlobalWorkerOptions.workerSrc = new URL('vendor/pdf.worker.min.mjs', document.baseURI).href;
    } catch (error) {
      console.error(error);
      showEnvironmentBanner('No se ha podido cargar el visor de PDF', [
        'Comprueba que vendor/pdf.min.mjs existe y que tu servidor entrega los archivos .mjs como text/javascript. También puede que tu navegador sea demasiado antiguo.',
      ]);
    }
  }

  start();
})();
