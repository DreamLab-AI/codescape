/** The canvas draws on demand: what must still happen without anybody asking twice. */
import { createRoot } from '@react-three/fiber';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mapOf } from '../map/estate';
import { CameraRig, mapBox } from '../scene/Camera';
import { SceneContext } from '../scene/context';
import { FrameState } from '../scene/frameState';
import { fitBox } from '../scene/mapView';
import { FrameDriver } from '../scene/Scene';
import { estate } from './fixtures';
import { live } from './live';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => vi.unstubAllGlobals());

/** Enough of a renderer for the frame loop. */
function renderer(canvas: HTMLCanvasElement) {
  return { domElement: canvas, render: () => undefined, setSize: () => undefined, setPixelRatio: () => undefined, shadowMap: {}, xr: { enabled: false, setAnimationLoop: () => undefined, addEventListener: () => undefined, removeEventListener: () => undefined } };
}
const settle = () => act(() => new Promise<void>((done) => setTimeout(done, 300)));

describe('a small repository that never moves', () => {
  it('is still brought into view once it arrives', async () => {
    const l = live();
    const frame = new FrameState();
    const canvas = document.createElement('canvas');
    document.body.append(canvas);
    const root = createRoot(canvas);
    await act(async () => {
      await root.configure({ gl: renderer(canvas) as never, frameloop: 'demand', size: { width: 1280, height: 800, top: 0, left: 0 }, camera: { fov: 50, position: [0, 0, 1200] } });
    });
    let camera: { position: { z: number } } | null = null;
    await act(async () => {
      const store = root.render(
        <SceneContext.Provider value={{ session: l.session, frame }}>
          <FrameDriver />
          <CameraRig />
        </SceneContext.Provider>,
      );
      camera = store.getState().camera;
    });
    await settle();
    await act(async () => {
      await l.landSnapshot(estate([['src/a.rs', 3], ['src/b.rs', 2]], []));
    });
    await settle();
    const box = mapBox(mapOf(l.session.store.getState())!);
    const full = { left: 0, top: 34, right: 1280, bottom: 800 };
    expect(camera!.position.z).toBeCloseTo(fitBox(box, 50, { w: 1280, h: 800 }, full).distance, 0);
    act(() => root.unmount());
    l.session.stop?.();
  });
});
