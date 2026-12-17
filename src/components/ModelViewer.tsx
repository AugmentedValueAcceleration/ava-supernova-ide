import { useEffect, useRef, useState, type CSSProperties } from 'react';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { tt } from '../lib/i18n';
import { Select } from './Select';

// ─── 3D model viewer — the IDE's mirror of the extension's ModelViewer ────
//
// Turn and zoom a model Ava built in Blender, from the .glb every build
// exports. Ava's preview render is the poster: shown while loading, and kept
// if WebGL is missing or the file will not load — never a blank card. Same
// lighting (RoomEnvironment) and framing as the extension, so a model looks
// the same on both surfaces.

/** What the buttons can ask of the clip that is playing. */
interface Player { pick: (name: string) => void; play: () => void; pause: () => void; loop: (on: boolean) => void; seek: (part: number) => void }

const PLAY_BUTTON: CSSProperties = { display: 'flex', width: 24, height: 24, flexShrink: 0, alignItems: 'center', justifyContent: 'center', borderRadius: 4, border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', padding: 0 };

/** `clip` = the animation to start on (an animation's own card), `loop` = whether it starts looping. */
function Viewer({ src, poster, alt, fill = false, clip: startClip, loop: startLoop = false }: { src: string; poster?: string; alt: string; fill?: boolean; clip?: string; loop?: boolean }) {
  const mountRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  // The clips in the file. What they picked is kept in `want`, so a new version
  // of the model (every step Ava makes) carries on with the same one.
  const [clips, setClips] = useState<string[]>([]);
  const [clip, setClip] = useState('');
  const [playing, setPlaying] = useState(false);
  const [looping, setLooping] = useState(startLoop);
  // Nothing moves until they press play, and then it plays once: a short clip going round and round is hard to look at.
  const want = useRef({ clip: startClip ?? '', playing: false, looping: startLoop });
  const player = useRef<Player | null>(null);
  const barRef = useRef<HTMLInputElement>(null);
  const timeRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    setState('loading');
    setClips([]);
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    } catch {
      setState('failed');
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    mount.appendChild(renderer.domElement);
    renderer.domElement.style.display = 'block';
    renderer.domElement.style.touchAction = 'none';

    const scene = new THREE.Scene();
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envMap = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environment = envMap;
    const camera = new THREE.PerspectiveCamera(40, 1, 0.01, 1000);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;

    const resize = () => {
      const w = mount.clientWidth || 1;
      const h = mount.clientHeight || 1;
      renderer.setSize(w, h, false);
      renderer.domElement.style.width = '100%';
      renderer.domElement.style.height = '100%';
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(mount);
    resize();

    let disposed = false;
    let frame = 0;
    let tick: (seconds: number) => void = () => {};
    let last = 0;
    const loop = (now = performance.now()) => {
      if (disposed) return;
      // A tab left in the background comes back where it was, not minutes on.
      tick(last ? Math.min((now - last) / 1000, 0.1) : 0);
      last = now;
      controls.update();
      renderer.render(scene, camera);
      frame = requestAnimationFrame(loop);
    };

    new GLTFLoader().load(src, (gltf) => {
      if (disposed) return;
      const model = gltf.scene;
      const box = new THREE.Box3().setFromObject(model);
      const size = box.getSize(new THREE.Vector3());
      model.position.sub(box.getCenter(new THREE.Vector3()));
      scene.add(model);
      const radius = Math.max(size.length() / 2, 1e-3);
      const dist = radius / Math.sin(THREE.MathUtils.degToRad(camera.fov / 2)) * 1.4;
      camera.position.set(dist * 0.6, dist * 0.45, dist * 0.65);
      camera.near = dist / 100;
      camera.far = dist * 100;
      camera.updateProjectionMatrix();
      controls.target.set(0, 0, 0);
      controls.minDistance = radius * 0.3;
      controls.maxDistance = dist * 6;
      controls.update();
      if (gltf.animations.length) {
        const mixer = new THREE.AnimationMixer(model);
        // A moving part leaves the space it was measured in, and would vanish at the edge of the view.
        model.traverse((o) => { o.frustumCulled = false; });
        let action: THREE.AnimationAction | null = null;
        const setLoop = () => {
          if (!action) return;
          action.setLoop(want.current.looping ? THREE.LoopRepeat : THREE.LoopOnce, Infinity);
          action.clampWhenFinished = true;
        };
        const pick = (name: string) => {
          mixer.stopAllAction();
          const found = gltf.animations.find((a) => a.name === name) ?? gltf.animations[0];
          action = mixer.clipAction(found);
          setLoop();
          action.reset().play();
          action.paused = !want.current.playing;
          mixer.update(0);
          setClip(found.name);
        };
        mixer.addEventListener('finished', () => { want.current.playing = false; setPlaying(false); });
        player.current = {
          pick: (name) => { want.current.clip = name; pick(name); },
          play: () => {
            if (!action) return;
            want.current.playing = true; setPlaying(true);
            // Played once to its end: again means from the start.
            if (!want.current.looping && action.time >= action.getClip().duration - 1e-3) action.reset();
            setLoop();
            action.enabled = true; action.paused = false; action.play();
          },
          pause: () => { want.current.playing = false; setPlaying(false); if (action) action.paused = true; },
          loop: (on) => { want.current.looping = on; setLooping(on); setLoop(); },
          seek: (part) => {
            if (!action) return;
            want.current.playing = false; setPlaying(false);
            action.enabled = true; action.play(); action.paused = true;
            action.time = part * action.getClip().duration;
            mixer.update(0);
          },
        };
        tick = (seconds) => {
          mixer.update(seconds);
          if (!action) return;
          const all = action.getClip().duration;
          if (barRef.current && all > 0) barRef.current.value = String(action.time / all);
          if (timeRef.current) timeRef.current.textContent = `${action.time.toFixed(2)} / ${all.toFixed(2)} s`;
        };
        pick(want.current.clip);
        // Not playing: stand as it was built, not on the clip's first frame (the first frame of Close is open).
        if (!want.current.playing) mixer.stopAllAction();
        setPlaying(want.current.playing);
        setClips(gltf.animations.map((a) => a.name));
      }
      setState('ready');
      loop();
    }, undefined, () => { if (!disposed) setState('failed'); });

    return () => {
      disposed = true;
      player.current = null;
      cancelAnimationFrame(frame);
      observer.disconnect();
      controls.dispose();
      scene.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        mesh.geometry?.dispose();
        const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
        for (const m of mats) {
          for (const v of Object.values(m)) if (v instanceof THREE.Texture) v.dispose();
          m.dispose();
        }
      });
      envMap.dispose();
      pmrem.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
    };
  }, [src]);

  const box: CSSProperties = fill ? { flex: 1, minHeight: 260 } : { height: '50vh', minHeight: 260 };
  return (
    <div style={{ position: 'relative', width: '100%', background: 'rgba(0,0,0,0.2)', ...box }}>
      <div ref={mountRef} style={{ position: 'absolute', inset: 0, visibility: state === 'ready' ? 'visible' : 'hidden' }} />
      {state !== 'ready' && poster && (
        <img src={poster} alt={alt} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain', padding: 16, boxSizing: 'border-box' }} />
      )}
      {state === 'ready' && clips.length > 0 && (
        <div style={{ position: 'absolute', bottom: 28, left: '50%', transform: 'translateX(-50%)', maxWidth: 'calc(100% - 16px)', display: 'flex', alignItems: 'center', gap: 8, borderRadius: 8, background: 'rgba(0,0,0,0.6)', padding: '6px 8px', fontSize: 11, color: '#fff', boxSizing: 'border-box' }}>
          <button
            type="button"
            onClick={() => (playing ? player.current?.pause() : player.current?.play())}
            title={playing ? tt('library.model.pause', 'Pause') : tt('library.model.play', 'Play')}
            aria-label={playing ? tt('library.model.pause', 'Pause') : tt('library.model.play', 'Play')}
            style={PLAY_BUTTON}
          >
            <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
              {playing ? <path d="M2 1h3v10H2zM7 1h3v10H7z" /> : <path d="M2 1l9 5-9 5z" />}
            </svg>
          </button>
          {clips.length > 1 ? (
            <Select
              size="sm"
              value={clip}
              onChange={(name) => player.current?.pick(name)}
              options={[...new Set(clips)].map((c) => ({ value: c, label: c }))}
              title={tt('library.model.clip', 'Animation')}
              style={{ minWidth: 0, maxWidth: 140, flexShrink: 0 }}
            />
          ) : (
            <span style={{ maxWidth: 140, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={clip}>{clip}</span>
          )}
          <input
            ref={barRef} type="range" min={0} max={1} step={0.001} defaultValue={0}
            onInput={(e) => player.current?.seek(Number(e.currentTarget.value))}
            aria-label={tt('library.model.clip_position', 'Position in the animation')}
            style={{ width: 96, minWidth: 0, flex: 1, accentColor: '#a855f7' }}
          />
          <span ref={timeRef} style={{ flexShrink: 0, fontVariantNumeric: 'tabular-nums', opacity: 0.8 }} />
          <button
            type="button"
            onClick={() => player.current?.loop(!looping)}
            aria-pressed={looping}
            title={tt('library.model.loop', 'Loop')}
            aria-label={tt('library.model.loop', 'Loop')}
            style={{ ...PLAY_BUTTON, background: looping ? 'rgba(255,255,255,0.2)' : 'transparent', opacity: looping ? 1 : 0.5 }}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M17 2l4 4-4 4M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4M21 13v2a3 3 0 0 1-3 3H3" />
            </svg>
          </button>
        </div>
      )}
      <div style={{ pointerEvents: 'none', position: 'absolute', bottom: 8, left: 0, right: 0, textAlign: 'center', fontSize: 10, color: '#8b8398' }}>
        {state === 'ready'
          ? tt('library.model.viewer_hint', 'Drag to turn · scroll to zoom · right-drag to move')
          : state === 'loading'
          ? tt('library.model.viewer_loading', 'Loading the 3D view…')
          : tt('library.model.viewer_failed', 'The 3D view could not load here — this is the preview render.')}
      </div>
    </div>
  );
}

export default Viewer;

