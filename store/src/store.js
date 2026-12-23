// Fills a store page from its query string (tools/capture.py sets it):
// img, the capture; scale, its pixel density; top, width and height, the part
// of it to show in CSS pixels; zoom, how much bigger to draw that part (the page's
// data-zoom otherwise); caption with
// *starred* words in the accent colour; sub, the line under it.
const params = new URLSearchParams(location.search);

function fillCapture(element, zoom) {
  const scale = Number(params.get('scale') || 1);
  const width = Number(params.get('width'));
  const img = document.createElement('img');
  img.src = params.get('img');
  img.addEventListener('load', () => {
    const height = Number(params.get('height')) || img.naturalHeight / scale;
    img.style.width = `${img.naturalWidth / scale * zoom}px`;
    img.style.marginTop = `${-Number(params.get('top') || 0) * zoom}px`;
    element.style.width = `${width * zoom}px`;
    element.style.height = `${height * zoom}px`;
  });
  element.append(img);
}

function fillCaption(element) {
  (params.get('caption') || '').split('*').forEach((part, i) => {
    const span = document.createElement('span');
    if (i % 2) span.className = 'accent';
    span.textContent = part;
    element.append(span);
  });
}

for (const element of document.querySelectorAll('.capture')) fillCapture(element, Number(params.get('zoom') || element.dataset.zoom || 1));
for (const element of document.querySelectorAll('[data-caption]')) fillCaption(element);
for (const element of document.querySelectorAll('[data-sub]')) element.textContent = params.get('sub') || '';
