'use client';
/**
 * Interactive 3D demonstration on the landing page. Fills its container and takes no props.
 *
 * The head is the cranial demonstration case, simplified by `backend/scripts/build_demo.py`.
 * It is drawn only when something changes: nothing moves unless the visitor moves it.
 */
import { useEffect, useRef, useState } from 'react';
import { Segmented, Spinner } from '@/components/ui';

type Depth = 'skin' | 'skull' | 'brain' | 'inside';
type Layer = Depth | 'vessels';
interface Part { key: string; label: string; color: string; layer: Layer; corners: { at: number; count: number }; triangles: { at: number; count: number } }
interface Head { low: number[]; high: number[]; steps: number; structures: Part[] }

const DEPTHS: { value: Depth; label: string }[] = [
  { value: 'skin', label: 'Skin' },
  { value: 'skull', label: 'Skull' },
  { value: 'brain', label: 'Brain' },
  { value: 'inside', label: 'Inside' },
];
/** How solid each layer is at each depth. Nothing is drawn at 0. */
const LOOK: Record<Depth, Record<Layer, number>> = {
  skin: { skin: 1, skull: 0, brain: 0, vessels: 0, inside: 0 },
  skull: { skin: 0.1, skull: 1, brain: 0, vessels: 0, inside: 0 },
  brain: { skin: 0.07, skull: 0, brain: 1, vessels: 1, inside: 0 },
  inside: { skin: 0.05, skull: 0, brain: 0.16, vessels: 1, inside: 1 },
};

interface Viewer { show: (depth: Depth) => void; dispose: () => void }

async function createViewer(stage: HTMLElement, signal: AbortSignal): Promise<{ viewer: Viewer; parts: Part[] }> {
  const [THREE, head, data] = await Promise.all([
    import('three'),
    fetch('/demo/head.json', { signal }).then((r) => (r.ok ? (r.json() as Promise<Head>) : Promise.reject(new Error('no model')))),
    fetch('/demo/head.bin', { signal }).then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error('no model')))),
  ]);
  const canvas = document.createElement('canvas');
  canvas.className = 'block size-full cursor-grab touch-pan-y outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent';
  canvas.tabIndex = 0;
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', '3D model of a head with a brain tumor. It is built from an average of many brains and shows no patient. Drag it, or use the arrow keys, to turn it.');
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'low-power' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(26, 1, 10, 2000);
  const lamp = new THREE.DirectionalLight(0xffffff, 2.3);
  lamp.position.set(-0.5, 0.7, 1);
  camera.add(lamp);
  scene.add(camera, new THREE.HemisphereLight(0xffffff, 0x2a3446, 1.1));

  // Patient coordinates (right, anterior, superior) to the screen's (right, up, towards the viewer): the face looks at the viewer.
  const root = new THREE.Group();
  root.matrixAutoUpdate = false;
  const [low, high] = [new THREE.Vector3(...head.low), new THREE.Vector3(...head.high)];
  const center = low.clone().add(high).multiplyScalar(0.5);
  root.matrix.set(-1, 0, 0, center.x, 0, 0, 1, -center.z, 0, 1, 0, -center.y, 0, 0, 0, 1);
  scene.add(root);
  const radius = high.clone().sub(low).length() / 2;

  const size = high.clone().sub(low);
  const meshes = head.structures.map((part) => {
    const packed = new Uint16Array(data, part.corners.at, part.corners.count * 3);
    const positions = new Float32Array(packed.length);
    for (let i = 0; i < packed.length; i++) positions[i] = head.low[i % 3] + (packed[i] / head.steps) * size.getComponent(i % 3);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setIndex(new THREE.BufferAttribute(new Uint16Array(data, part.triangles.at, part.triangles.count * 3), 1));
    geometry.computeVertexNormals();
    const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color: part.color, roughness: 0.78, metalness: 0 }));
    mesh.renderOrder = part.layer === 'skin' ? 2 : 1;
    root.add(mesh);
    return { part, mesh };
  });

  let queued = 0;
  const draw = () => {
    queued = 0;
    renderer.render(scene, camera);
  };
  const redraw = () => {
    queued ||= requestAnimationFrame(draw);
  };

  // Seen from the patient's right front, where the tumor is.
  let [turn, tilt] = [-0.62, 0.16];
  const place = () => {
    const narrow = Math.min(camera.fov, camera.fov * camera.aspect) * (Math.PI / 360);
    const distance = (radius * 0.86) / Math.sin(narrow);
    camera.position.set(Math.sin(turn) * Math.cos(tilt) * distance, Math.sin(tilt) * distance, Math.cos(turn) * Math.cos(tilt) * distance);
    camera.lookAt(0, 0, 0);
    redraw();
  };
  const rotate = (dx: number, dy: number) => {
    turn -= dx;
    tilt = Math.max(-1.3, Math.min(1.3, tilt + dy));
    place();
  };

  const fit = () => {
    const [width, height] = [stage.clientWidth, stage.clientHeight];
    if (!width || !height) return;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    place();
    draw(); // at once, so that the picture never lags behind its frame
  };
  const observer = new ResizeObserver(fit);

  let last: [number, number] | null = null;
  const down = (event: PointerEvent) => {
    if (event.button !== 0) return;
    last = [event.clientX, event.clientY];
    canvas.setPointerCapture(event.pointerId);
    canvas.style.cursor = 'grabbing';
  };
  const move = (event: PointerEvent) => {
    if (!last) return;
    rotate((event.clientX - last[0]) * 0.008, (event.clientY - last[1]) * 0.006);
    last = [event.clientX, event.clientY];
  };
  const up = () => {
    last = null;
    canvas.style.cursor = '';
  };
  const key = (event: KeyboardEvent) => {
    const step: Record<string, [number, number]> = { ArrowLeft: [0.2, 0], ArrowRight: [-0.2, 0], ArrowUp: [0, 0.15], ArrowDown: [0, -0.15] };
    if (!step[event.key]) return;
    event.preventDefault();
    rotate(...step[event.key]);
  };
  canvas.addEventListener('pointerdown', down);
  canvas.addEventListener('pointermove', move);
  canvas.addEventListener('pointerup', up);
  canvas.addEventListener('pointercancel', up);
  canvas.addEventListener('keydown', key);
  canvas.addEventListener('webglcontextrestored', redraw);

  const viewer: Viewer = {
    show(depth) {
      for (const { part, mesh } of meshes) {
        const opacity = LOOK[depth][part.layer];
        const material = mesh.material;
        mesh.visible = opacity > 0;
        if (material.transparent !== opacity < 1) material.needsUpdate = true;
        material.transparent = opacity < 1;
        material.depthWrite = opacity === 1;
        material.opacity = opacity;
      }
      redraw();
    },
    dispose() {
      observer.disconnect();
      cancelAnimationFrame(queued);
      for (const { mesh } of meshes) {
        mesh.geometry.dispose();
        mesh.material.dispose();
      }
      renderer.dispose();
      canvas.remove();
    },
  };
  if (signal.aborted) {
    viewer.dispose();
    throw new DOMException('Stopped', 'AbortError');
  }
  stage.append(canvas);
  observer.observe(stage);
  fit();
  return { viewer, parts: head.structures };
}

export function HeroDemo() {
  const stage = useRef<HTMLDivElement>(null);
  const viewer = useRef<Viewer | null>(null);
  const shown = useRef<Depth>('inside');
  const [depth, setDepth] = useState<Depth>('inside');
  const [parts, setParts] = useState<Part[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const stop = new AbortController();
    createViewer(stage.current!, stop.signal).then(
      (made) => {
        viewer.current = made.viewer;
        made.viewer.show(shown.current);
        setParts(made.parts);
      },
      () => !stop.signal.aborted && setFailed(true),
    );
    return () => {
      stop.abort();
      viewer.current?.dispose();
      viewer.current = null;
    };
  }, []);
  useEffect(() => {
    shown.current = depth;
    viewer.current?.show(depth);
  }, [depth]);

  const legend = (parts ?? []).filter((part) => LOOK[depth][part.layer] === 1);
  return (
    <div className="relative size-full overflow-hidden bg-sunken">
      {/* On narrow screens the head keeps clear of the texts above and the control below it. */}
      <div ref={stage} className="absolute inset-x-0 bottom-14 top-[4.5rem] lg:inset-0" />
      {!parts && (
        <div className="absolute inset-0 flex items-center justify-center px-6 text-center text-[13px] text-faint">
          {failed ? 'The 3D demonstration could not be shown in this browser. It needs WebGL.' : <Spinner size={20} label="Loading the 3D demonstration" />}
        </div>
      )}
      {parts && (
        <>
          <p className="pointer-events-none absolute left-4 top-4 max-w-[17rem] text-[13px] leading-snug text-faint sm:left-6">
            Demonstration head built from the ICBM 152 average brain, with an invented tumor. It shows no patient. Drag to turn it.
          </p>
          <ul aria-label="Structures shown" className="pointer-events-none absolute right-4 top-4 space-y-1 text-[13px] text-dim sm:right-6">
            {legend.map((part) => (
              <li key={part.key} className="flex items-center justify-end gap-2">
                {part.label}
                <span aria-hidden className="size-2.5 rounded-full" style={{ background: part.color }} />
              </li>
            ))}
          </ul>
          <div className="absolute inset-x-4 bottom-4 flex items-center gap-3 sm:inset-x-6">
            <span aria-hidden className="text-[13px] text-dim">Show</span>
            <Segmented ariaLabel="Layer to show" value={depth} onChange={setDepth} options={DEPTHS} className="bg-surface/80 backdrop-blur-sm" />
          </div>
        </>
      )}
    </div>
  );
}
