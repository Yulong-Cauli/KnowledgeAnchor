export function setupImageGestures(dialog, image) {
  const bar = document.createElement('header');
  const reset = document.createElement('button');
  reset.className = 'btn';
  reset.type = 'button';
  bar.append(reset, dialog.querySelector('button'));
  const stage = document.createElement('div');
  stage.className = 'image-stage';
  stage.append(image);
  dialog.append(bar, stage);

  let scale = 1, x = 0, y = 0;
  const clamp = (value, limit) => Math.max(-limit, Math.min(limit, value));
  function paint() {
    x = clamp(x, Math.max(0, (image.offsetWidth * scale - stage.clientWidth) / 2));
    y = clamp(y, Math.max(0, (image.offsetHeight * scale - stage.clientHeight) / 2));
    image.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
    reset.textContent = scale === 1 ? '双指缩放' : `复位 · ${scale.toFixed(1)}×`;
    reset.disabled = scale === 1;
  }
  reset.onclick = () => {
    scale = 1;
    x = y = 0;
    paint();
  };

  // Rebase whenever a finger lands or lifts, including pinch-to-pan transitions.
  let previous;
  function sample(touches) {
    if (!touches.length || touches.length > 2) return null;
    const [a, b = a] = touches;
    const box = stage.getBoundingClientRect();
    return {
      x: (a.clientX + b.clientX - box.left - box.right) / 2,
      y: (a.clientY + b.clientY - box.top - box.bottom) / 2,
      span: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
    };
  }
  for (const type of ['touchstart', 'touchend', 'touchcancel']) {
    stage.addEventListener(type, event => { previous = sample(event.targetTouches); }, { passive: true });
  }
  stage.addEventListener('touchmove', event => {
    const next = sample(event.targetTouches);
    if (previous && next) {
      const ratio = previous.span ? next.span / previous.span : 1;
      const zoom = Math.max(1, Math.min(8, scale * ratio));
      // Keep the same image point under the moving midpoint of the two fingers.
      x = next.x + (x - previous.x) * zoom / scale;
      y = next.y + (y - previous.y) * zoom / scale;
      scale = zoom;
      paint();
    }
    previous = next;
  }, { passive: true });
  const observer = new ResizeObserver(paint);
  observer.observe(stage);
  observer.observe(image);
  dialog.addEventListener('close', () => observer.disconnect(), { once: true });
  paint();
}
