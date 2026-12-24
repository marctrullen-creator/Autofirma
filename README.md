# firmar-pdf

Página web estática para firmar PDF con certificado digital mediante AutoFirma. Sin servidor, sin cuentas y sin subir documentos.

## Probar en local

Hace falta un servidor HTTP: el navegador no carga módulos `.mjs` desde `file://`. Si abres `index.html` con doble clic, la página lo explica.

Con Node.js, desde la carpeta del proyecto:

```powershell
npx --yes http-server -p 8080 -c-1
```

Entra en <http://localhost:8080>. Con Python también sirve `python -m http.server 8080`. En ambos casos el servidor debe entregar los `.mjs` como `text/javascript`.

Para firmar necesitas [AutoFirma](https://firmaelectronica.gob.es/descargas) y un certificado instalado (FNMT, DNI electrónico u otro).

### Lista de comprobación

1. Pulsa **Probar con un documento de ejemplo**.
2. Dibuja el sello en la página 2 y pulsa **Firmar con AutoFirma**.
3. Acepta el aviso del navegador, elige el certificado y descarga el PDF.
4. Abre el resultado: el sello debe estar donde lo dibujaste y el panel de firmas debe reconocer la firma.
5. Repite en modo **Invisible**, cancelando en AutoFirma, y con un PDF que tenga alguna página girada.

## Publicar

Sube la carpeta completa a cualquier alojamiento estático con HTTPS (GitHub Pages, por ejemplo). No hay compilación.

## Archivos

| Archivo | Contenido |
|---|---|
| `index.html` | Estructura, textos y política de seguridad (CSP) |
| `styles.css` | Diseño, modo claro y oscuro automático |
| `app.js` | Lógica, dividida en 11 secciones con índice al principio |
| `vendor/` | Bibliotecas de terceros sin modificar |

## Decisiones técnicas

**Privacidad comprobable.** La CSP de `index.html` solo permite conexiones a `wss://127.0.0.1`, que es AutoFirma. El navegador bloquea cualquier otra. Si añades analítica, fuentes remotas o un servidor intermedio, tendrás que cambiarla, y la promesa de privacidad de la página dejará de ser cierta.

**Coordenadas.** El sello se guarda en puntos sobre la página visible. `sealToSignatureRect()` lo convierte al sistema del PDF teniendo en cuenta giro, `CropBox` y origen desplazado. AutoFirma aplica por su cuenta el giro de la página, así que la función lo deshace antes de enviar las coordenadas, que van en puntos enteros.

**Parámetros PAdES.** Los nombres se han contrastado con `PdfExtraParams.java`, del [código oficial](https://github.com/ctt-gob-es/clienteafirma). El motivo es `signReason` y el lugar `signatureProductionCity`.

**AutoScript.** Se carga una vez y se reutiliza la conexión. Sus diálogos se desactivan con `SupportDialog.enableSupportDialog(false)`, porque los estados los muestra la página.

## Límites conocidos

- Tamaño máximo de 50 MB (`MAX_FILE_BYTES` en `app.js`).
- No abre PDF protegidos con contraseña.
- En móvil no se puede firmar: AutoFirma exige allí un servidor intermedio.
- La vista previa puede omitir imágenes JPEG 2000 o JBIG2, habituales en algunos escaneados, porque los decodificadores opcionales de PDF.js no están en `vendor/`. El archivo que se firma siempre es el original completo.

## Licencias y atribuciones

El código propio se publica bajo EUPL 1.2 o posterior (`LICENSE`). Al redistribuir o actualizar:

- Conserva `LICENSE`, `THIRD_PARTY.md` y `vendor/licenses/` junto a la aplicación, también en la versión publicada. El pie de la página enlaza a los dos primeros.
- No modifiques los archivos de `vendor/`. Si actualizas uno, cambia en `THIRD_PARTY.md` su versión y su huella, y copia la licencia nueva si ha cambiado.

```powershell
Get-FileHash vendor\* -Algorithm SHA256 | Format-Table Hash, Path
```
