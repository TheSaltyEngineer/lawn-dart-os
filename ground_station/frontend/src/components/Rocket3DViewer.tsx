import React, { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";
import type { Quaternion } from "../utils/imuAhrs";

interface Rocket3DViewerProps {
  quat: Quaternion;
}

export const Rocket3DViewer: React.FC<Rocket3DViewerProps> = ({ quat }) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const quatRef = useRef<Quaternion>(quat);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    quatRef.current = quat;
  }, [quat]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const width = container.clientWidth || 320;
    const height = container.clientHeight || 260;

    const scene = new THREE.Scene();

    const camera = new THREE.PerspectiveCamera(42, width / height, 0.05, 100);
    camera.position.set(2.4, 1.4, 2.8);

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setClearColor(0x000000, 0);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height);
    container.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.target.set(0, 0.1, 0);

    // Lighting
    const ambient = new THREE.AmbientLight(0x94a3b8, 1.1);
    scene.add(ambient);

    const keyLight = new THREE.DirectionalLight(0xe0f2fe, 2.0);
    keyLight.position.set(3, 5, 4);
    scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0x22d3ee, 1.2);
    rimLight.position.set(-4, 2, -3);
    scene.add(rimLight);

    // Reference pad grid & axes
    const grid = new THREE.GridHelper(3.5, 14, 0x475569, 0x64748b);
    grid.position.y = -1.25;
    scene.add(grid);

    const axes = new THREE.AxesHelper(0.6);
    axes.position.set(-1.3, -1.24, -1.3);
    scene.add(axes);

    // Pivot group rotated by live IMU quaternion
    const rocketPivot = new THREE.Group();
    scene.add(rocketPivot);

    // IMU electronics sled location marker (exact CAD sled: Z≈445mm, X=0..2mm, Y=-7.5..7.5mm)
    const imuMarker = new THREE.Mesh(
      new THREE.BoxGeometry(0.02, 0.085, 0.07),
      new THREE.MeshStandardMaterial({
        color: 0x34d399,
        emissive: 0x10b981,
        emissiveIntensity: 0.9,
        roughness: 0.3,
      })
    );
    imuMarker.position.set(0.014, 0.843, 0);
    rocketPivot.add(imuMarker);

    // Load CM_Rocket_ASM.stl
    const loader = new STLLoader();
    let meshRef: THREE.Mesh | null = null;
    loader.load(
      "/models/CM_Rocket_ASM.stl",
      (geometry) => {
        geometry.computeVertexNormals();
        geometry.computeBoundingBox();

        const bbox = geometry.boundingBox!;
        const center = new THREE.Vector3();
        bbox.getCenter(center);
        const size = new THREE.Vector3();
        bbox.getSize(size);
        const maxDim = Math.max(size.x, size.y, size.z) || 1;
        const scale = 2.4 / maxDim;

        // Keep true rocket centerline (X=0, Y=0) and center vertically on Z
        geometry.translate(0, 0, -center.z);

        const material = new THREE.MeshPhysicalMaterial({
          color: 0x38bdf8,
          emissive: 0x082f49,
          emissiveIntensity: 0.35,
          metalness: 0.25,
          roughness: 0.35,
          transparent: true,
          opacity: 0.82,
          side: THREE.DoubleSide,
        });

        const mesh = new THREE.Mesh(geometry, material);
        mesh.scale.setScalar(scale);
        // CAD Z-up -> Three.js Y-up
        mesh.rotation.x = -Math.PI / 2;
        rocketPivot.add(mesh);
        meshRef = mesh;
        setLoading(false);
      },
      undefined,
      () => {
        setLoadError("Failed to load CM_Rocket_ASM.stl");
        setLoading(false);
      }
    );

    const targetQuat = new THREE.Quaternion();
    let rafId = 0;

    const animate = () => {
      rafId = requestAnimationFrame(animate);
      const q = quatRef.current;
      // Map Rocket Z-up quaternion (w, x, y, z) -> Three.js Y-up (x, z, -y, w)
      targetQuat.set(q.x, q.z, -q.y, q.w).normalize();
      rocketPivot.quaternion.slerp(targetQuat, 0.35);
      controls.update();
      renderer.render(scene, camera);
    };
    animate();

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.floor(entry.contentRect.width);
        const h = Math.floor(entry.contentRect.height);
        if (w > 0 && h > 0) {
          camera.aspect = w / h;
          camera.updateProjectionMatrix();
          renderer.setSize(w, h);
        }
      }
    });
    resizeObserver.observe(container);

    return () => {
      cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      controls.dispose();
      if (meshRef) {
        meshRef.geometry.dispose();
        (meshRef.material as THREE.Material).dispose();
      }
      renderer.dispose();
      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
      }
    };
  }, []);

  return (
    <div className="relative min-h-[240px] flex-1 w-full overflow-hidden rounded-lg border border-slate-800 bg-[#070B14]">
      <div ref={containerRef} className="h-full w-full" />
      {loading && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-[#070B14]/80 font-mono text-xs text-cyan-300">
          LOADING 3D ROCKET STL...
        </div>
      )}
      {loadError && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-[#070B14]/90 font-mono text-xs text-rose-400">
          {loadError}
        </div>
      )}
      <div className="pointer-events-none absolute bottom-1.5 left-2 font-mono text-[10px] text-slate-500">
        DRAG TO ORBIT • SCROLL TO ZOOM
      </div>
    </div>
  );
};
