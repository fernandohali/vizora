import React, { useEffect, useRef, useState, useCallback } from 'react';
import * as THREE from 'three';
import { EXACT_BUILDING_POLYGONS, EXACT_TREES_3D } from './fentec3DGeometryData';

export interface MonitoringCameraConfig {
  id: string;
  code: string;
  name: string;
  locationLabel: string;
  sectorId: string;
  // Posição no sistema de coordenadas oficial 3179 x 2245 da FENTEC 2026
  x: number;
  y: number;
  // Altura de instalação em metros (ex: 2.5m a 15m)
  height: number;
  // Rotação horizontal em graus (0 a 360, onde 0 = Leste/Direita, 90 = Sul/Baixo, 180 = Oeste/Esquerda, 270 = Norte/Cima)
  yaw: number;
  // Inclinação vertical em graus (-5 a -75, negativo = apontando para baixo)
  pitch: number;
  // Ângulo de abertura horizontal (FOV) em graus (25 a 120)
  fov: number;
  // Alcance da cobertura no mapa (unidades da planta, 120 a 750)
  range: number;
  color: string;
  // ID da câmera física/worker de IA vinculada (ex: 'cam-porta-1', 'cam-porta-2', 'cam-porta-3' ou '')
  physicalCamId: string;
}

export interface CameraLiveTelemetry {
  running: boolean;
  people: number;
  entries: number;
  exits: number;
  fps: number;
  frameAgeMs?: number;
}

export interface TrackedPerson3D {
  id: string;
  shortId: string;
  x: number;
  y: number;
  camera: string;
}

export interface CameraViewTarget {
  x: number;
  y: number;
  zoomDistance?: number;
  azimuthDeg?: number;
  polarDeg?: number;
  timestamp: number;
}

export interface HeatmapCameraData {
  cells: [number, number, number][];
  max: number;
  person_seconds: number;
}

export interface HeatmapPayload {
  grid: [number, number];
  window_min: number;
  cameras: Record<string, HeatmapCameraData>;
}

interface Fentec3DSceneProps {
  mapMode: 'fentec-dark' | 'fentec-light' | 'render-3d' | 'heatmap' | 'flow';
  cameras: MonitoringCameraConfig[];
  selectedCameraId: string | null;
  interactionMode: 'navigate' | 'edit-camera';
  showCoverageCones: boolean;
  showCoverageOverlap: boolean;
  showArchLabels: boolean;
  cameraTelemetry: Record<string, CameraLiveTelemetry>;
  trackedPeople: TrackedPerson3D[];
  viewTargetRequest: CameraViewTarget | null;
  resetSignal: number;
  onSelectCamera: (camId: string) => void;
  onUpdateCameraPosition: (camId: string, x: number, y: number) => void;
  onDoubleClickFocus?: (x: number, y: number) => void;
  heatmapData?: HeatmapPayload | null;
}

const PLAN_W = 3179;
const PLAN_H = 2245;
// Recorte ativo vertical da planta (remove as faixas vazias de papel acima de y=275 e abaixo de y=1975)
const ACTIVE_Y_MIN = 275;
const ACTIVE_Y_MAX = 1975;
const ACTIVE_H = ACTIVE_Y_MAX - ACTIVE_Y_MIN;
const ACTIVE_CENTER_Y = (ACTIVE_Y_MIN + ACTIVE_Y_MAX) / 2;

function toWorldX(planX: number): number {
  return planX - PLAN_W / 2;
}

function toWorldZ(planY: number): number {
  return planY - PLAN_H / 2;
}

// Projeta um ponto da imagem (u, v normalizados; v=1 é o rodapé, perto da câmera)
// no chão da planta, dentro do mesmo setor de visão desenhado para a câmera
// (yaw ± fov/2, alcance range × fator de inclinação), com perspectiva pela
// altura e inclinação. Aproximação: não substitui calibração por pontos.
function projectImagePointToPlan(cam: MonitoringCameraConfig, u: number, v: number): { x: number; y: number } {
  const yawRad = (cam.yaw * Math.PI) / 180;
  const pitchRad = (cam.pitch * Math.PI) / 180;
  const fovRad = (cam.fov * Math.PI) / 180;
  const pitchFactor = Math.max(0.45, Math.cos(Math.abs(pitchRad) * 0.85));
  const effectiveRange = cam.range * pitchFactor;
  const vFov = 2 * Math.atan(Math.tan(fovRad / 2) * (9 / 16));
  const minDepression = (10 * Math.PI) / 180;
  const height = Math.max(1, cam.height || 4);
  const groundDistance = (row: number) => {
    const elevation = Math.min(pitchRad + Math.atan((0.5 - row) * 2 * Math.tan(vFov / 2)), -minDepression);
    return height / Math.tan(-elevation);
  };
  const far = groundDistance(0);
  const dist = Math.min(1, groundDistance(v) / far) * effectiveRange;
  const ang = yawRad + (u - 0.5) * fovRad;
  return { x: cam.x + Math.cos(ang) * dist, y: cam.y + Math.sin(ang) * dist };
}

// Paleta das zonas de calor (0 = frio/transparente, 1 = mais movimentado).
const HEAT_STOPS: Array<[number, [number, number, number]]> = [
  [0.0, [34, 200, 245]],
  [0.35, [52, 211, 153]],
  [0.6, [250, 204, 21]],
  [0.8, [249, 115, 22]],
  [1.0, [239, 68, 68]],
];

function heatColor(t: number): [number, number, number] {
  for (let i = 1; i < HEAT_STOPS.length; i++) {
    const [t1, c1] = HEAT_STOPS[i];
    const [t0, c0] = HEAT_STOPS[i - 1];
    if (t <= t1) {
      const k = (t - t0) / (t1 - t0);
      return [0, 1, 2].map((j) => Math.round(c0[j] + (c1[j] - c0[j]) * k)) as [number, number, number];
    }
  }
  return HEAT_STOPS[HEAT_STOPS.length - 1][1];
}

function toPlanX(worldX: number): number {
  return Math.max(40, Math.min(PLAN_W - 40, worldX + PLAN_W / 2));
}

function toPlanY(worldZ: number): number {
  return Math.max(ACTIVE_Y_MIN + 20, Math.min(ACTIVE_Y_MAX - 20, worldZ + PLAN_H / 2));
}

// Coordenadas exatas extraídas via OpenCV das 29 tendas 3x3 (4 Feira Agrícola + 25 Expositores 3x3)
const EXACT_TENTS_3X3: Array<{ x: number; y: number; rot: number }> = [
  // Feira Agrícola (4 tendas 3x3 no corredor norte)
  { x: 1217, y: 760, rot: 8.5 },
  { x: 1207, y: 827, rot: 8.5 },
  { x: 1197, y: 895, rot: 8.5 },
  { x: 1186, y: 963, rot: 8.5 },
  // Alameda 25 Expositores 3x3 — Fileira Norte (13 tendas exatas)
  { x: 753, y: 1154, rot: 8.5 },
  { x: 818, y: 1164, rot: 8.5 },
  { x: 883, y: 1174, rot: 8.5 },
  { x: 950, y: 1185, rot: 8.5 },
  { x: 1015, y: 1195, rot: 8.5 },
  { x: 1080, y: 1205, rot: 8.5 },
  { x: 1222, y: 1228, rot: 8.5 },
  { x: 1287, y: 1238, rot: 8.5 },
  { x: 1352, y: 1248, rot: 8.5 },
  { x: 1424, y: 1261, rot: 8.5 },
  { x: 1489, y: 1271, rot: 8.5 },
  { x: 1554, y: 1281, rot: 8.5 },
  { x: 1619, y: 1291, rot: 8.5 },
  // Alameda 25 Expositores 3x3 — Fileira Sul (12 tendas exatas)
  { x: 731, y: 1306, rot: 8.5 },
  { x: 796, y: 1316, rot: 8.5 },
  { x: 861, y: 1326, rot: 8.5 },
  { x: 1074, y: 1358, rot: 8.5 },
  { x: 1139, y: 1368, rot: 8.5 },
  { x: 1204, y: 1378, rot: 8.5 },
  { x: 1275, y: 1389, rot: 8.5 },
  { x: 1340, y: 1399, rot: 8.5 },
  { x: 1405, y: 1409, rot: 8.5 },
  { x: 1476, y: 1419, rot: 8.5 },
  { x: 1541, y: 1429, rot: 8.5 },
  { x: 1606, y: 1439, rot: 8.5 },
];

// 5 Barracas Gastronômicas da Praça de Alimentação (coordenadas exatas OpenCV)
const FOOD_STALLS_3D = [
  { label: 'CREPE', x: 1871, y: 1653 },
  { label: 'DOCES', x: 1943, y: 1664 },
  { label: 'TAPIOCA', x: 2014, y: 1675 },
  { label: 'PASTEL', x: 2085, y: 1685 },
  { label: 'C. QUENTE', x: 2153, y: 1695 },
];

// Etiquetas Arquitetônicas 3D ancoradas nas alturas reais das edificações e tendas
const ARCH_LABELS_3D: Array<{
  id: string;
  title: string;
  sub?: string;
  x: number;
  y: number;
  zHeight: number;
  color: string;
}> = [
  { id: 'lbl-amb', title: '+ AMBULÂNCIA', sub: 'Via Oeste', x: 154, y: 795, zHeight: 36, color: '#ef4444' },
  { id: 'lbl-p02-w', title: 'PORTAL 02', sub: 'Portão Esquerdo', x: 297, y: 1170, zHeight: 54, color: '#3b82f6' },
  { id: 'lbl-exp-w', title: 'EXPOSIÇÃO 8×8', sub: 'Pavilhão Oeste', x: 510, y: 1205, zHeight: 74, color: '#eab308' },
  { id: 'lbl-25exp', title: '25 EXPOSITORES 3×3', sub: 'Alameda Central', x: 1215, y: 1295, zHeight: 46, color: '#a855f7' },
  { id: 'lbl-sala5', title: 'SALA 5', sub: 'Pavilhão UESB', x: 913, y: 614, zHeight: 56, color: '#38bdf8' },
  { id: 'lbl-sala6', title: 'SALA 6', sub: 'Pavilhão UESB', x: 1105, y: 640, zHeight: 56, color: '#38bdf8' },
  { id: 'lbl-games', title: 'GAMES FINAL', sub: 'Arena de Jogos', x: 1235, y: 520, zHeight: 54, color: '#c084fc' },
  { id: 'lbl-agro', title: 'FEIRA AGRÍCOLA', sub: '4 Tendas 3×3', x: 1202, y: 862, zHeight: 48, color: '#22c55e' },
  { id: 'lbl-artes', title: 'ARTES E MEMÓRIAS', sub: 'Acesso Cultural', x: 1850, y: 985, zHeight: 56, color: '#ec4899' },
  { id: 'lbl-audit', title: 'AUDITÓRIO UESB', sub: 'Plateia em Leque', x: 2193, y: 880, zHeight: 68, color: '#0ea5e9' },
  { id: 'lbl-exp-e', title: 'EXPOSIÇÃO 8×8', sub: 'Pavilhão Leste', x: 2151, y: 1451, zHeight: 74, color: '#eab308' },
  { id: 'lbl-p02-e', title: 'PORTAL 02', sub: 'Portão Direito', x: 2394, y: 1480, zHeight: 54, color: '#3b82f6' },
  { id: 'lbl-alim', title: 'PRAÇA DE ALIMENTAÇÃO', sub: '5 Barracas Gastronômicas', x: 2014, y: 1675, zHeight: 48, color: '#ef4444' },
  { id: 'lbl-pub', title: 'PÚBLICO', sub: 'Plateia em Arco', x: 2265, y: 1785, zHeight: 34, color: '#fb923c' },
  { id: 'lbl-palco', title: 'PALCO 9×9', sub: 'Músicas · Danças · Academia · Teatro', x: 2542, y: 1842, zHeight: 82, color: '#facc15' },
];

export const Fentec3DScene: React.FC<Fentec3DSceneProps> = ({
  mapMode,
  cameras,
  selectedCameraId,
  interactionMode,
  showCoverageCones,
  showCoverageOverlap,
  showArchLabels,
  cameraTelemetry,
  trackedPeople,
  viewTargetRequest,
  resetSignal,
  onSelectCamera,
  onUpdateCameraPosition,
  onDoubleClickFocus,
  heatmapData,
}) => {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const groundMeshRef = useRef<THREE.Mesh | null>(null);
  const groundMatRef = useRef<THREE.MeshStandardMaterial | null>(null);
  const texturesRef = useRef<Record<string, THREE.Texture>>({});

  // Grupos dinâmicos na cena 3D
  const camerasGroupRef = useRef<THREE.Group | null>(null);
  const peopleGroupRef = useRef<THREE.Group | null>(null);
  const heatmapGroupRef = useRef<THREE.Group | null>(null);
  const focusRingRef = useRef<THREE.Mesh | null>(null);

  // Refs diretas para os elementos DOM de marcadores e etiquetas (evita 60 re-renders por segundo!)
  const camPinDomRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const archLabelDomRefs = useRef<Record<string, HTMLDivElement | null>>({});

  // Estado da Câmera Orbital 3D (Enquadramento amplo que preenche toda a tela!)
  const orbitStateRef = useRef({
    target: new THREE.Vector3(toWorldX(1485), 0, toWorldZ(1145)),
    currentTarget: new THREE.Vector3(toWorldX(1485), 0, toWorldZ(1145)),
    distance: 1120,
    currentDistance: 1120,
    azimuth: 0.0,
    currentAzimuth: 0.0,
    polar: 0.74, // ~42° de inclinação 3D realista
    currentPolar: 0.74,
  });

  // Controle de mouse / drag
  const pointerStateRef = useRef<{
    button: number;
    isDown: boolean;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    moved: boolean;
    draggingCameraId: string | null;
  }>({
    button: -1,
    isDown: false,
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    moved: false,
    draggingCameraId: null,
  });

  const [isDraggingCameraId, setIsDraggingCameraId] = useState<string | null>(null);

  // Refs atualizadas para uso dentro do loop de animação/eventos
  const camerasListRef = useRef(cameras);
  camerasListRef.current = cameras;
  const interactionModeRef = useRef(interactionMode);
  interactionModeRef.current = interactionMode;
  const selectedCamIdRef = useRef(selectedCameraId);
  selectedCamIdRef.current = selectedCameraId;

  // Função auxiliar para criar uma tenda piramidal 3D completa (colunas + cobertura piramidal + testeira)
  const build3DTent = useCallback(
    (
      width: number,
      depth: number,
      legHeight: number,
      roofHeight: number,
      canopyColor: number,
      trimColor: number
    ) => {
      const group = new THREE.Group();

      // 4 Colunas metálicas nos cantos
      const colRadius = Math.max(1.1, width * 0.02);
      const colGeo = new THREE.CylinderGeometry(colRadius, colRadius, legHeight, 8);
      const colMat = new THREE.MeshStandardMaterial({
        color: 0xe2e8f0,
        roughness: 0.35,
        metalness: 0.8,
      });
      const halfW = width * 0.46;
      const halfD = depth * 0.46;
      [
        [-halfW, -halfD],
        [halfW, -halfD],
        [-halfW, halfD],
        [halfW, halfD],
      ].forEach(([cx, cz]) => {
        const col = new THREE.Mesh(colGeo, colMat);
        col.position.set(cx, legHeight / 2, cz);
        col.castShadow = true;
        group.add(col);
      });

      // Saia/Testeira perimetral da tenda
      const valanceH = Math.max(4.0, roofHeight * 0.26);
      const valanceGeo = new THREE.BoxGeometry(width, valanceH, depth);
      const valanceMat = new THREE.MeshStandardMaterial({
        color: trimColor,
        roughness: 0.45,
        metalness: 0.1,
      });
      const valanceMesh = new THREE.Mesh(valanceGeo, valanceMat);
      valanceMesh.position.y = legHeight;
      valanceMesh.castShadow = true;
      valanceMesh.receiveShadow = true;
      group.add(valanceMesh);

      // Cobertura Piramidal 3D Real (4 águas)
      const pyramidRadius = Math.hypot(width, width) / 2;
      const coneGeo = new THREE.ConeGeometry(pyramidRadius, roofHeight, 4);
      coneGeo.rotateY(Math.PI / 4);
      coneGeo.scale(1, 1, depth / width);
      const coneMat = new THREE.MeshStandardMaterial({
        color: canopyColor,
        roughness: 0.36,
        metalness: 0.12,
        flatShading: true,
      });
      const coneMesh = new THREE.Mesh(coneGeo, coneMat);
      coneMesh.position.y = legHeight + valanceH / 2 + roofHeight / 2 - 0.5;
      coneMesh.castShadow = true;
      coneMesh.receiveShadow = true;
      group.add(coneMesh);

      return group;
    },
    []
  );

  // Inicialização da Cena 3D WebGL (Three.js)
  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const width = container.clientWidth || 1280;
    const height = container.clientHeight || 740;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x091622);
    scene.fog = new THREE.FogExp2(0x091622, 0.00012);
    sceneRef.current = scene;

    const camera = new THREE.PerspectiveCamera(38, width / height, 10, 9500);
    cameraRef.current = camera;

    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
    });
    renderer.setSize(width, height);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.15;
    container.innerHTML = '';
    container.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    // 1. ILUMINAÇÃO 3D REALISTA
    const hemiLight = new THREE.HemisphereLight(0xe0f2fe, 0x1e293b, 0.92);
    hemiLight.position.set(0, 1200, 0);
    scene.add(hemiLight);

    const sunLight = new THREE.DirectionalLight(0xfffbeb, 1.55);
    sunLight.position.set(-620, 1180, 680);
    sunLight.castShadow = true;
    sunLight.shadow.mapSize.width = 2048;
    sunLight.shadow.mapSize.height = 2048;
    sunLight.shadow.camera.near = 150;
    sunLight.shadow.camera.far = 3600;
    const d = 1750;
    sunLight.shadow.camera.left = -d;
    sunLight.shadow.camera.right = d;
    sunLight.shadow.camera.top = d;
    sunLight.shadow.camera.bottom = -d;
    sunLight.shadow.bias = -0.0004;
    scene.add(sunLight);

    const fillLight = new THREE.DirectionalLight(0x38bdf8, 0.45);
    fillLight.position.set(950, 650, -850);
    scene.add(fillLight);

    // 2. PLANO DE TERRENO OFICIAL FENTEC 2026 (Recortado na área útil para preencher toda a tela sem bordas pretas!)
    const textureLoader = new THREE.TextureLoader();
    const maxAniso = renderer.capabilities.getMaxAnisotropy();
    const loadMapTex = (url: string) => {
      const tex = textureLoader.load(url);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = maxAniso;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.magFilter = THREE.LinearFilter;
      // Mapear exatamente a faixa útil vertical [ACTIVE_Y_MIN .. ACTIVE_Y_MAX]
      const vMin = 1 - ACTIVE_Y_MAX / PLAN_H;
      const vMax = 1 - ACTIVE_Y_MIN / PLAN_H;
      tex.offset.set(0, vMin);
      tex.repeat.set(1, vMax - vMin);
      return tex;
    };

    texturesRef.current = {
      'fentec-dark': loadMapTex('/campus/FENTEC-2026-Model-1-dark.jpg'),
      'fentec-light': loadMapTex('/campus/FENTEC-2026-Model-1.jpg'),
      'render-3d': loadMapTex('/campus/fentec-2026-mapa-3d.jpg'),
    };

    const centerZ = toWorldZ(ACTIVE_CENTER_Y);

    // Base espessa de maquete arquitetônica sob a área útil do campus
    const plinthGeo = new THREE.BoxGeometry(PLAN_W + 30, 28, ACTIVE_H + 30);
    const plinthMat = new THREE.MeshStandardMaterial({
      color: 0x0f2419,
      roughness: 0.85,
      metalness: 0.15,
    });
    const plinthMesh = new THREE.Mesh(plinthGeo, plinthMat);
    plinthMesh.position.set(0, -14.2, centerZ);
    scene.add(plinthMesh);

    const groundGeo = new THREE.PlaneGeometry(PLAN_W, ACTIVE_H, 1, 1);
    groundGeo.rotateX(-Math.PI / 2);
    const groundMat = new THREE.MeshStandardMaterial({
      map: texturesRef.current['fentec-dark'],
      roughness: 0.78,
      metalness: 0.06,
    });
    groundMatRef.current = groundMat;
    const groundMesh = new THREE.Mesh(groundGeo, groundMat);
    groundMesh.position.set(0, 0, centerZ);
    groundMesh.receiveShadow = true;
    groundMesh.name = 'fentec-ground';
    scene.add(groundMesh);
    groundMeshRef.current = groundMesh;

    // 3. EDIFICAÇÕES 3D VOLUMÉTRICAS EXTRAÍDAS PIXEL-A-PIXEL DOS CONTORNOS DA PLANTA OFICIAL
    const buildingsGroup = new THREE.Group();

    const wallMat = new THREE.MeshStandardMaterial({
      color: 0xe2e8f0,
      roughness: 0.45,
      metalness: 0.08,
      transparent: true,
      opacity: 0.9,
    });
    const capMat = new THREE.MeshStandardMaterial({
      color: 0x8b75a8,
      roughness: 0.4,
      metalness: 0.15,
    });

    // Extrudar as paredes perimetrais exatas de cada um dos 37 polígonos de salas/blocos da planta!
    EXACT_BUILDING_POLYGONS.forEach((poly) => {
      const pts = poly.pts;
      const h = poly.height;
      const wallThick = 4.2;

      for (let i = 0; i < pts.length; i++) {
        const [x1, y1] = pts[i];
        const [x2, y2] = pts[(i + 1) % pts.length];
        const wx1 = toWorldX(x1);
        const wz1 = toWorldZ(y1);
        const wx2 = toWorldX(x2);
        const wz2 = toWorldZ(y2);

        const segLen = Math.hypot(wx2 - wx1, wz2 - wz1);
        if (segLen < 6) continue;
        const ang = Math.atan2(wz2 - wz1, wx2 - wx1);

        const wallMesh = new THREE.Mesh(new THREE.BoxGeometry(segLen + wallThick * 0.5, h, wallThick), wallMat);
        wallMesh.position.set((wx1 + wx2) / 2, h / 2, (wz1 + wz2) / 2);
        wallMesh.rotation.y = -ang;
        wallMesh.castShadow = true;
        wallMesh.receiveShadow = true;
        buildingsGroup.add(wallMesh);

        // Platibanda superior lilás
        const capMesh = new THREE.Mesh(new THREE.BoxGeometry(segLen + wallThick, 2.8, wallThick + 2.5), capMat);
        capMesh.position.set((wx1 + wx2) / 2, h + 1.4, (wz1 + wz2) / 2);
        capMesh.rotation.y = -ang;
        buildingsGroup.add(capMesh);
      }
    });

    scene.add(buildingsGroup);

    // 4. TENDAS 3D PIRAMIDAIS EXATAS (29x Tendas 3x3 + 2x Pavilhões Duplos 8x8 + 5x Alimentação + Palco 9x9)
    const structuresGroup = new THREE.Group();

    // 4.1 Todas as 29 Tendas 3x3 nas coordenadas exatas medidas na planta
    EXACT_TENTS_3X3.forEach((t) => {
      const tent3x3 = build3DTent(63, 50, 18, 16, 0xfacc15, 0xca8a04);
      tent3x3.position.set(toWorldX(t.x), 0.5, toWorldZ(t.y));
      tent3x3.rotation.y = (-t.rot * Math.PI) / 180;
      structuresGroup.add(tent3x3);
    });

    // 4.2 Pavilhão Exposição 8x8 Oeste (Dupla Pirâmide Exata: x=307..708, y=1106..1299)
    [
      { x: 412, y: 1190 },
      { x: 606, y: 1219 },
    ].forEach((p) => {
      const expTent = build3DTent(196, 174, 34, 34, 0xfacc15, 0xa16207);
      expTent.position.set(toWorldX(p.x), 0.5, toWorldZ(p.y));
      expTent.rotation.y = (-8.5 * Math.PI) / 180;
      structuresGroup.add(expTent);
    });

    // 4.3 Pavilhão Exposição 8x8 Leste (Dupla Pirâmide Exata: x=1948..2350, y=1356..1546)
    [
      { x: 2052, y: 1436 },
      { x: 2248, y: 1465 },
    ].forEach((p) => {
      const expTent = build3DTent(196, 174, 34, 34, 0xfacc15, 0xa16207);
      expTent.position.set(toWorldX(p.x), 0.5, toWorldZ(p.y));
      expTent.rotation.y = (-8.5 * Math.PI) / 180;
      structuresGroup.add(expTent);
    });

    // 4.4 5 Barracas Gastronômicas da Praça de Alimentação (com testeira vermelha)
    FOOD_STALLS_3D.forEach((st) => {
      const stallMesh = build3DTent(65, 52, 20, 17, 0xfacc15, 0xdc2626);
      stallMesh.position.set(toWorldX(st.x), 0.5, toWorldZ(st.y));
      stallMesh.rotation.y = (-8.5 * Math.PI) / 180;
      structuresGroup.add(stallMesh);
    });

    // 4.5 Palco Principal 9x9 (x=2542, y=1842)
    const stage9x9 = build3DTent(196, 154, 40, 36, 0xfacc15, 0x1e293b);
    const stageDeck = new THREE.Mesh(
      new THREE.BoxGeometry(188, 9, 146),
      new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.6 })
    );
    stageDeck.position.y = 4.5;
    stage9x9.add(stageDeck);
    stage9x9.position.set(toWorldX(2542), 0.5, toWorldZ(1842));
    stage9x9.rotation.y = (-8.5 * Math.PI) / 180;
    structuresGroup.add(stage9x9);

    // 4.6 Pórticos 3D dos 3 Portais (PORTAL 02 Oeste, Norte e Leste)
    const buildPortalArch3D = (x: number, y: number, rotDeg: number) => {
      const pGroup = new THREE.Group();
      const blueMat = new THREE.MeshStandardMaterial({ color: 0x1d4ed8, roughness: 0.35, metalness: 0.25 });
      const redMat = new THREE.MeshStandardMaterial({ color: 0xdc2626, roughness: 0.4, metalness: 0.2 });

      const leftPillar = new THREE.Mesh(new THREE.BoxGeometry(10, 44, 10), blueMat);
      leftPillar.position.set(-28, 22, 0);
      leftPillar.castShadow = true;

      const rightPillar = new THREE.Mesh(new THREE.BoxGeometry(10, 44, 10), redMat);
      rightPillar.position.set(28, 22, 0);
      rightPillar.castShadow = true;

      const topBeam = new THREE.Mesh(new THREE.BoxGeometry(70, 11, 12), blueMat);
      topBeam.position.set(0, 44, 0);
      topBeam.castShadow = true;

      pGroup.add(leftPillar, rightPillar, topBeam);
      pGroup.position.set(toWorldX(x), 0, toWorldZ(y));
      pGroup.rotation.y = (-rotDeg * Math.PI) / 180;
      return pGroup;
    };
    structuresGroup.add(buildPortalArch3D(297, 1170, 82));
    structuresGroup.add(buildPortalArch3D(663, 439, 8.5));
    structuresGroup.add(buildPortalArch3D(2394, 1480, 82));

    // 4.7 Ambulância 3D na Via Oeste
    const ambGroup = new THREE.Group();
    const ambBody = new THREE.Mesh(
      new THREE.BoxGeometry(34, 24, 64),
      new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.3, metalness: 0.2 })
    );
    ambBody.position.y = 14;
    ambBody.castShadow = true;
    const ambStripe = new THREE.Mesh(
      new THREE.BoxGeometry(35, 5, 65),
      new THREE.MeshStandardMaterial({ color: 0xdc2626, roughness: 0.4 })
    );
    ambStripe.position.y = 13;
    const ambSiren = new THREE.Mesh(
      new THREE.BoxGeometry(15, 4, 6),
      new THREE.MeshStandardMaterial({ color: 0xef4444, emissive: 0xdc2626, emissiveIntensity: 0.9 })
    );
    ambSiren.position.set(0, 27, -16);
    ambGroup.add(ambBody, ambStripe, ambSiren);
    ambGroup.position.set(toWorldX(154), 0, toWorldZ(795));
    ambGroup.rotation.y = (8 * Math.PI) / 180;
    structuresGroup.add(ambGroup);

    // 4.8 Árvores 3D Volumétricas nas 109 posições reais extraídas da planta
    const trunkMat = new THREE.MeshStandardMaterial({ color: 0x5c4033, roughness: 0.9 });
    const leafMatDark = new THREE.MeshStandardMaterial({ color: 0x15803d, roughness: 0.75 });
    const leafMatLight = new THREE.MeshStandardMaterial({ color: 0x22c55e, roughness: 0.7 });

    EXACT_TREES_3D.forEach((tr) => {
      const treeGroup = new THREE.Group();
      const s = tr.scale * 0.88;
      const trunk = new THREE.Mesh(new THREE.CylinderGeometry(2.8 * s, 4.2 * s, 22 * s, 7), trunkMat);
      trunk.position.y = 11 * s;
      trunk.castShadow = true;
      treeGroup.add(trunk);

      const c1 = new THREE.Mesh(new THREE.DodecahedronGeometry(19 * s, 1), leafMatDark);
      c1.position.set(0, 29 * s, 0);
      c1.castShadow = true;
      c1.receiveShadow = true;

      const c2 = new THREE.Mesh(new THREE.DodecahedronGeometry(14 * s, 1), leafMatLight);
      c2.position.set(6 * s, 36 * s, 4 * s);
      c2.castShadow = true;

      treeGroup.add(c1, c2);
      treeGroup.position.set(toWorldX(tr.x), 0, toWorldZ(tr.y));
      structuresGroup.add(treeGroup);
    });

    scene.add(structuresGroup);

    // 5. GRUPOS DINÂMICOS (Câmeras + Cones 3D, Pessoas Rastreadas, Mapa de Calor e Anel de Duplo Clique)
    const camsGroup = new THREE.Group();
    scene.add(camsGroup);
    camerasGroupRef.current = camsGroup;

    const peopleGroup = new THREE.Group();
    scene.add(peopleGroup);
    peopleGroupRef.current = peopleGroup;

    const heatGroup = new THREE.Group();
    scene.add(heatGroup);
    heatmapGroupRef.current = heatGroup;

    // Anel visual quando o usuário dá duplo clique em um local para centralizar
    const ringGeo = new THREE.RingGeometry(12, 22, 32);
    ringGeo.rotateX(-Math.PI / 2);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0,
    });
    const focusRing = new THREE.Mesh(ringGeo, ringMat);
    focusRing.position.y = 6;
    scene.add(focusRing);
    focusRingRef.current = focusRing;

    // Loop de Renderização 60fps com anticolisão de marcadores de câmeras na tela
    let rafId = 0;
    const projVec = new THREE.Vector3();
    const camPosVec = new THREE.Vector3();

    const animate = () => {
      rafId = requestAnimationFrame(animate);

      const st = orbitStateRef.current;
      const damp = 0.14;
      st.currentTarget.lerp(st.target, damp);
      st.currentDistance += (st.distance - st.currentDistance) * damp;
      st.currentAzimuth += (st.azimuth - st.currentAzimuth) * damp;
      st.currentPolar += (st.polar - st.currentPolar) * damp;

      const sinP = Math.sin(st.currentPolar);
      const cosP = Math.cos(st.currentPolar);
      const sinA = Math.sin(st.currentAzimuth);
      const cosA = Math.cos(st.currentAzimuth);

      camera.position.set(
        st.currentTarget.x + st.currentDistance * sinP * sinA,
        st.currentTarget.y + st.currentDistance * cosP,
        st.currentTarget.z + st.currentDistance * sinP * cosA
      );
      camera.lookAt(st.currentTarget);

      if (focusRingRef.current) {
        const mat = focusRingRef.current.material as THREE.MeshBasicMaterial;
        if (mat.opacity > 0.01) {
          mat.opacity *= 0.94;
          focusRingRef.current.scale.multiplyScalar(1.025);
        }
      }

      renderer.render(scene, camera);

      const w = renderer.domElement.clientWidth;
      const h = renderer.domElement.clientHeight;
      if (w > 0 && h > 0) {
        // Calcular posições projetadas das 6 câmeras e separar caso duas estejam muito próximas na tela (ex: CAM-02 e CAM-03)
        const rawPins: Array<{ id: string; sx: number; sy: number; vis: boolean }> = [];
        camerasListRef.current.forEach((c) => {
          const poleH = c.height * 9.5;
          projVec.set(toWorldX(c.x), poleH + 16, toWorldZ(c.y));
          projVec.project(camera);
          const sx = (projVec.x * 0.5 + 0.5) * w;
          const sy = (-projVec.y * 0.5 + 0.5) * h;
          const vis = projVec.z < 1.0 && sx >= -60 && sx <= w + 60 && sy >= -60 && sy <= h + 60;
          rawPins.push({ id: c.id, sx, sy, vis });
        });

        // Anticolisão rápida em espaço de tela para que os badges nunca fiquem um em cima do outro
        for (let iter = 0; iter < 2; iter++) {
          for (let i = 0; i < rawPins.length; i++) {
            for (let j = i + 1; j < rawPins.length; j++) {
              if (!rawPins[i].vis || !rawPins[j].vis) continue;
              const dx = rawPins[j].sx - rawPins[i].sx;
              const dy = rawPins[j].sy - rawPins[i].sy;
              if (Math.abs(dx) < 110 && Math.abs(dy) < 34) {
                const pushY = dy >= 0 ? 18 - dy * 0.5 : -18 - dy * 0.5;
                rawPins[i].sy -= pushY * 0.55;
                rawPins[j].sy += pushY * 0.55;
              }
            }
          }
        }

        rawPins.forEach((p) => {
          const pinEl = camPinDomRefs.current[p.id];
          if (!pinEl) return;
          if (p.vis) {
            pinEl.style.display = 'flex';
            pinEl.style.transform = `translate3d(${p.sx.toFixed(1)}px, ${p.sy.toFixed(1)}px, 0) translate(-50%, -100%)`;
          } else {
            pinEl.style.display = 'none';
          }
        });

        ARCH_LABELS_3D.forEach((lbl) => {
          const lblEl = archLabelDomRefs.current[lbl.id];
          if (!lblEl) return;
          const wx = toWorldX(lbl.x);
          const wz = toWorldZ(lbl.y);
          projVec.set(wx, lbl.zHeight, wz);
          projVec.project(camera);
          const sx = (projVec.x * 0.5 + 0.5) * w;
          const sy = (-projVec.y * 0.5 + 0.5) * h;
          const dist = camera.position.distanceTo(camPosVec.set(wx, lbl.zHeight, wz));
          const vis = projVec.z < 1.0 && dist <= 2800 && sx >= 10 && sx <= w - 10 && sy >= 10 && sy <= h - 10;
          if (vis) {
            const scale = Math.max(0.72, Math.min(1.08, 1250 / Math.max(600, dist)));
            lblEl.style.display = 'inline-flex';
            lblEl.style.transform = `translate3d(${sx.toFixed(1)}px, ${sy.toFixed(1)}px, 0) translate(-50%, -100%) scale(${scale.toFixed(2)})`;
          } else {
            lblEl.style.display = 'none';
          }
        });
      }
    };

    rafId = requestAnimationFrame(animate);

    const handleResize = () => {
      if (!container || !rendererRef.current || !cameraRef.current) return;
      const nw = container.clientWidth;
      const nh = container.clientHeight;
      if (nw > 0 && nh > 0) {
        cameraRef.current.aspect = nw / nh;
        cameraRef.current.updateProjectionMatrix();
        rendererRef.current.setSize(nw, nh, true);
      }
    };

    // ResizeObserver garante que o canvas WebGL SEMPRE ocupe 100% da caixa mesmo ao recolher/abrir o painel lateral!
    const resizeObs = new ResizeObserver(() => {
      handleResize();
    });
    resizeObs.observe(container);
    window.addEventListener('resize', handleResize);
    // Garantir ajuste após o primeiro frame de layout
    const initTimer = window.setTimeout(handleResize, 60);

    return () => {
      window.clearTimeout(initTimer);
      resizeObs.disconnect();
      window.removeEventListener('resize', handleResize);
      cancelAnimationFrame(rafId);
      renderer.dispose();
    };
  }, [build3DTent]);

  // Atualizar textura do piso conforme o modo selecionado
  useEffect(() => {
    const mat = groundMatRef.current;
    const scene = sceneRef.current;
    if (!mat || !scene) return;

    if (mapMode === 'fentec-light') {
      mat.map = texturesRef.current['fentec-light'];
      scene.background = new THREE.Color(0xdbe4f0);
      scene.fog = new THREE.FogExp2(0xdbe4f0, 0.00012);
    } else if (mapMode === 'render-3d') {
      mat.map = texturesRef.current['render-3d'];
      scene.background = new THREE.Color(0x091622);
      scene.fog = new THREE.FogExp2(0x091622, 0.00012);
    } else {
      mat.map = texturesRef.current['fentec-dark'];
      scene.background = new THREE.Color(0x091622);
      scene.fog = new THREE.FogExp2(0x091622, 0.00012);
    }
    mat.needsUpdate = true;
  }, [mapMode]);

  // Centralizar suavemente quando o usuário seleciona uma câmera ou setor
  useEffect(() => {
    if (!viewTargetRequest) return;
    const st = orbitStateRef.current;
    st.target.set(toWorldX(viewTargetRequest.x), 0, toWorldZ(viewTargetRequest.y));
    if (viewTargetRequest.zoomDistance !== undefined) {
      st.distance = viewTargetRequest.zoomDistance;
    }
    if (viewTargetRequest.azimuthDeg !== undefined) {
      st.azimuth = (viewTargetRequest.azimuthDeg * Math.PI) / 180;
    }
    if (viewTargetRequest.polarDeg !== undefined) {
      st.polar = (viewTargetRequest.polarDeg * Math.PI) / 180;
    }
  }, [viewTargetRequest]);

  // Redefinir visualização para o ângulo inicial do campus
  useEffect(() => {
    if (resetSignal === 0) return;
    const st = orbitStateRef.current;
    st.target.set(toWorldX(1485), 0, toWorldZ(1145));
    st.distance = 1120;
    st.azimuth = 0.0;
    st.polar = 0.74;
  }, [resetSignal]);

  // Reconstruir os Modelos 3D das 6 Câmeras e seus Cones de Visão Semitransparentes em Tempo Real
  useEffect(() => {
    const group = camerasGroupRef.current;
    if (!group) return;

    while (group.children.length > 0) {
      group.remove(group.children[0]);
    }

    cameras.forEach((cam) => {
      const isSelected = cam.id === selectedCameraId;
      const camNode = new THREE.Group();
      camNode.name = `camera-node-${cam.id}`;
      camNode.userData = { cameraId: cam.id };

      const wx = toWorldX(cam.x);
      const wz = toWorldZ(cam.y);
      const poleHeight = Math.max(20, cam.height * 9.5);
      const camColor = new THREE.Color(cam.color);

      // 1. Base / Pedestal de fixação no solo
      const baseRingGeo = new THREE.CylinderGeometry(isSelected ? 20 : 14, isSelected ? 22 : 16, 4, 24);
      const baseRingMat = new THREE.MeshStandardMaterial({
        color: isSelected ? 0x38bdf8 : camColor,
        emissive: isSelected ? 0x0284c7 : camColor,
        emissiveIntensity: isSelected ? 0.65 : 0.25,
        roughness: 0.3,
      });
      const baseRing = new THREE.Mesh(baseRingGeo, baseRingMat);
      baseRing.position.set(wx, 2.5, wz);
      baseRing.userData = { cameraId: cam.id };
      camNode.add(baseRing);

      // 2. Poste / Mastro de Instalação 3D
      const poleGeo = new THREE.CylinderGeometry(2.2, 3.2, poleHeight, 12);
      const poleMat = new THREE.MeshStandardMaterial({
        color: isSelected ? 0xf8fafc : 0x94a3b8,
        metalness: 0.8,
        roughness: 0.25,
      });
      const poleMesh = new THREE.Mesh(poleGeo, poleMat);
      poleMesh.position.set(wx, poleHeight / 2 + 2, wz);
      poleMesh.castShadow = true;
      poleMesh.userData = { cameraId: cam.id };
      camNode.add(poleMesh);

      // 3. Cabeçote da Câmera 3D orientado por Yaw (0-360°) e Pitch
      const headPivot = new THREE.Group();
      headPivot.position.set(wx, poleHeight + 4, wz);
      const yawRad = (cam.yaw * Math.PI) / 180;
      const pitchRad = (cam.pitch * Math.PI) / 180;

      const dirVec = new THREE.Vector3(
        Math.cos(yawRad) * Math.cos(pitchRad),
        Math.sin(pitchRad),
        Math.sin(yawRad) * Math.cos(pitchRad)
      ).normalize();

      const headBody = new THREE.Mesh(
        new THREE.BoxGeometry(15, 9, 9),
        new THREE.MeshStandardMaterial({
          color: 0xf8fafc,
          roughness: 0.25,
          metalness: 0.5,
        })
      );
      headBody.userData = { cameraId: cam.id };
      const lensMesh = new THREE.Mesh(
        new THREE.CylinderGeometry(3.8, 3.8, 5.5, 16),
        new THREE.MeshStandardMaterial({
          color: camColor,
          emissive: camColor,
          emissiveIntensity: 0.7,
        })
      );
      lensMesh.rotation.z = -Math.PI / 2;
      lensMesh.position.x = 9.5;
      headBody.add(lensMesh);

      const lookQuat = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(1, 0, 0), dirVec);
      headPivot.quaternion.copy(lookQuat);
      headPivot.add(headBody);
      camNode.add(headPivot);

      // 4. CONE DE VISÃO 3D SEMITRANSPARENTE + SETOR PROJETADO NO SOLO
      if (showCoverageCones) {
        const fovRad = (cam.fov * Math.PI) / 180;
        const pitchFactor = Math.max(0.45, Math.cos(Math.abs(pitchRad) * 0.85));
        const effectiveRange = cam.range * pitchFactor;

        const halfSpread = fovRad / 2;
        const startPt = new THREE.Vector3(wx, poleHeight + 4, wz);
        const groundY = 3.5;

        const arcSegments = 24;
        const arcPoints: THREE.Vector3[] = [];
        for (let i = 0; i <= arcSegments; i++) {
          const ang = yawRad - halfSpread + (i / arcSegments) * fovRad;
          arcPoints.push(
            new THREE.Vector3(
              wx + Math.cos(ang) * effectiveRange,
              groundY,
              wz + Math.sin(ang) * effectiveRange
            )
          );
        }

        const conePositions: number[] = [];
        for (let i = 0; i < arcSegments; i++) {
          const p1 = arcPoints[i];
          const p2 = arcPoints[i + 1];
          conePositions.push(startPt.x, startPt.y, startPt.z, p1.x, p1.y, p1.z, p2.x, p2.y, p2.z);
        }
        const cone3DGeo = new THREE.BufferGeometry();
        cone3DGeo.setAttribute('position', new THREE.Float32BufferAttribute(conePositions, 3));
        cone3DGeo.computeVertexNormals();

        const cone3DMat = new THREE.MeshBasicMaterial({
          color: camColor,
          transparent: true,
          opacity: isSelected ? 0.22 : 0.11,
          side: THREE.DoubleSide,
          depthWrite: false,
        });
        const cone3DMesh = new THREE.Mesh(cone3DGeo, cone3DMat);
        camNode.add(cone3DMesh);

        const edgePts = [
          startPt,
          arcPoints[0],
          startPt,
          arcPoints[arcSegments],
          startPt,
          arcPoints[Math.floor(arcSegments / 2)],
        ];
        const edgeGeo = new THREE.BufferGeometry().setFromPoints(edgePts);
        const edgeMat = new THREE.LineBasicMaterial({
          color: isSelected ? 0xffffff : camColor,
          transparent: true,
          opacity: isSelected ? 0.88 : 0.5,
        });
        camNode.add(new THREE.LineSegments(edgeGeo, edgeMat));

        const groundCenter = new THREE.Vector3(wx, groundY, wz);
        const groundSectorPos: number[] = [];
        for (let i = 0; i < arcSegments; i++) {
          const p1 = arcPoints[i];
          const p2 = arcPoints[i + 1];
          groundSectorPos.push(
            groundCenter.x,
            groundCenter.y,
            groundCenter.z,
            p1.x,
            p1.y,
            p1.z,
            p2.x,
            p2.y,
            p2.z
          );
        }
        const groundSectorGeo = new THREE.BufferGeometry();
        groundSectorGeo.setAttribute('position', new THREE.Float32BufferAttribute(groundSectorPos, 3));

        const groundSectorMat = new THREE.MeshBasicMaterial({
          color: camColor,
          transparent: true,
          opacity: showCoverageOverlap ? 0.34 : isSelected ? 0.26 : 0.16,
          side: THREE.DoubleSide,
          depthWrite: false,
          blending: showCoverageOverlap ? THREE.AdditiveBlending : THREE.NormalBlending,
        });
        const groundSectorMesh = new THREE.Mesh(groundSectorGeo, groundSectorMat);
        camNode.add(groundSectorMesh);

        const arcLineGeo = new THREE.BufferGeometry().setFromPoints([
          groundCenter,
          ...arcPoints,
          groundCenter,
        ]);
        const arcLineMat = new THREE.LineBasicMaterial({
          color: isSelected ? 0xffffff : camColor,
          transparent: true,
          opacity: isSelected ? 0.95 : 0.72,
        });
        camNode.add(new THREE.Line(arcLineGeo, arcLineMat));
      }

      group.add(camNode);
    });
  }, [cameras, selectedCameraId, showCoverageCones, showCoverageOverlap]);

  // Zonas de calor reais: permanência (pessoa-segundos) acumulada pela IA em cada
  // câmera, projetada no setor de visão da câmera e pintada como textura no chão.
  useEffect(() => {
    const heatGroup = heatmapGroupRef.current;
    if (!heatGroup) return;

    heatGroup.children.forEach((child) => {
      const mesh = child as THREE.Mesh;
      mesh.geometry?.dispose();
      const mat = mesh.material as THREE.MeshBasicMaterial | undefined;
      mat?.map?.dispose();
      mat?.dispose();
    });
    heatGroup.clear();

    if (mapMode !== 'heatmap' || !heatmapData) return;
    const [gridW, gridH] = heatmapData.grid;
    const linked = cameras.filter((cam) => cam.physicalCamId && heatmapData.cameras[cam.physicalCamId]);
    const globalMax = Math.max(0, ...linked.map((cam) => heatmapData.cameras[cam.physicalCamId].max));
    if (!linked.length || globalMax <= 0) return;

    const texW = 1024;
    const scale = texW / PLAN_W;
    const texH = Math.round(ACTIVE_H * scale);
    const canvas = document.createElement('canvas');
    canvas.width = texW;
    canvas.height = texH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    // 1) Intensidade acumulada (só alfa).
    linked.forEach((cam) => {
      const data = heatmapData.cameras[cam.physicalCamId];
      data.cells.forEach(([cx, cy, value]) => {
        const p = projectImagePointToPlan(cam, (cx + 0.5) / gridW, (cy + 0.5) / gridH);
        const px = p.x * scale;
        const py = (p.y - ACTIVE_Y_MIN) * scale;
        const intensity = Math.sqrt(value / globalMax);
        const radius = 7 + 9 * (1 - (cy + 0.5) / gridH);
        const g = ctx.createRadialGradient(px, py, 0, px, py, radius);
        g.addColorStop(0, `rgba(0,0,0,${(0.55 * intensity).toFixed(3)})`);
        g.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = g;
        ctx.fillRect(px - radius, py - radius, radius * 2, radius * 2);
      });
    });

    // 2) Colorir pela paleta.
    const img = ctx.getImageData(0, 0, texW, texH);
    const px = img.data;
    for (let i = 0; i < px.length; i += 4) {
      const a = px[i + 3] / 255;
      if (a <= 0.01) {
        px[i + 3] = 0;
        continue;
      }
      const [r, g, b] = heatColor(Math.min(1, a));
      px[i] = r;
      px[i + 1] = g;
      px[i + 2] = b;
      px[i + 3] = Math.round(Math.min(1, 0.25 + a) * 215);
    }
    ctx.putImageData(img, 0, 0);

    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    const plane = new THREE.Mesh(
      new THREE.PlaneGeometry(PLAN_W, ACTIVE_H),
      new THREE.MeshBasicMaterial({ map: texture, transparent: true, depthWrite: false })
    );
    plane.rotation.x = -Math.PI / 2;
    plane.position.set(0, 6.5, toWorldZ(ACTIVE_CENTER_Y));
    plane.renderOrder = 2;
    heatGroup.add(plane);
  }, [mapMode, cameras, heatmapData]);

  // Atualizar Pessoas Rastreadas em 3D
  useEffect(() => {
    const pGroup = peopleGroupRef.current;
    if (!pGroup) return;

    while (pGroup.children.length > 0) {
      pGroup.remove(pGroup.children[0]);
    }

    trackedPeople.forEach((p) => {
      const avatar = new THREE.Group();
      const body = new THREE.Mesh(
        new THREE.CylinderGeometry(4.5, 5.5, 16, 12),
        new THREE.MeshStandardMaterial({ color: 0x38bdf8, emissive: 0x0284c7, emissiveIntensity: 0.4 })
      );
      body.position.y = 11;
      const head = new THREE.Mesh(
        new THREE.SphereGeometry(5, 12, 12),
        new THREE.MeshStandardMaterial({ color: 0xe0f2fe })
      );
      head.position.y = 22;
      avatar.add(body, head);
      avatar.position.set(toWorldX(p.x), 0, toWorldZ(p.y));
      pGroup.add(avatar);
    });
  }, [trackedPeople]);

  // Utilitário de Raycast no plano do chão
  const raycastGroundPoint = useCallback((clientX: number, clientY: number): THREE.Vector3 | null => {
    const renderer = rendererRef.current;
    const camera = cameraRef.current;
    const ground = groundMeshRef.current;
    if (!renderer || !camera || !ground) return null;

    const rect = renderer.domElement.getBoundingClientRect();
    const ndcX = ((clientX - rect.left) / rect.width) * 2 - 1;
    const ndcY = -((clientY - rect.top) / rect.height) * 2 + 1;

    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), camera);
    const hits = raycaster.intersectObject(ground, false);
    if (hits.length > 0) {
      return hits[0].point;
    }
    return null;
  }, []);

  // Utilitário de Raycast em marcadores 3D de câmeras
  const raycastCameraNode = useCallback((clientX: number, clientY: number): string | null => {
    const renderer = rendererRef.current;
    const camera = cameraRef.current;
    const camsGroup = camerasGroupRef.current;
    if (!renderer || !camera || !camsGroup) return null;

    const rect = renderer.domElement.getBoundingClientRect();
    const ndcX = ((clientX - rect.left) / rect.width) * 2 - 1;
    const ndcY = -((clientY - rect.top) / rect.height) * 2 + 1;

    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), camera);
    const hits = raycaster.intersectObjects(camsGroup.children, true);
    for (const hit of hits) {
      let obj: THREE.Object3D | null = hit.object;
      while (obj) {
        if (obj.userData && obj.userData.cameraId) {
          return obj.userData.cameraId as string;
        }
        obj = obj.parent;
      }
    }
    return null;
  }, []);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('.cam-3d-floating-pin, .arch-3d-floating-label')) {
      return;
    }

    const hitCamId = e.button === 0 ? raycastCameraNode(e.clientX, e.clientY) : null;

    if (e.button === 0 && hitCamId && interactionModeRef.current === 'edit-camera') {
      onSelectCamera(hitCamId);
      pointerStateRef.current = {
        button: 0,
        isDown: true,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        moved: false,
        draggingCameraId: hitCamId,
      };
      setIsDraggingCameraId(hitCamId);
      e.currentTarget.setPointerCapture(e.pointerId);
      return;
    }

    pointerStateRef.current = {
      button: e.button,
      isDown: true,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      moved: false,
      draggingCameraId: null,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const ps = pointerStateRef.current;
    if (!ps.isDown) return;

    const dx = e.clientX - ps.lastX;
    const dy = e.clientY - ps.lastY;
    if (Math.abs(e.clientX - ps.startX) > 3 || Math.abs(e.clientY - ps.startY) > 3) {
      ps.moved = true;
    }
    ps.lastX = e.clientX;
    ps.lastY = e.clientY;

    if (ps.draggingCameraId) {
      const groundPt = raycastGroundPoint(e.clientX, e.clientY);
      if (groundPt) {
        const nextX = Math.round(toPlanX(groundPt.x));
        const nextY = Math.round(toPlanY(groundPt.z));
        onUpdateCameraPosition(ps.draggingCameraId, nextX, nextY);
      }
      return;
    }

    const st = orbitStateRef.current;

    if (ps.button === 0) {
      st.azimuth -= dx * 0.0055;
      st.polar = Math.max(0.08, Math.min(1.36, st.polar - dy * 0.0048));
    } else if (ps.button === 2 || ps.button === 1) {
      const panFactor = st.currentDistance * 0.0011;
      const forwardX = -Math.sin(st.currentAzimuth);
      const forwardZ = -Math.cos(st.currentAzimuth);
      const rightX = Math.cos(st.currentAzimuth);
      const rightZ = -Math.sin(st.currentAzimuth);

      st.target.x -= (rightX * dx - forwardX * dy) * panFactor;
      st.target.z -= (rightZ * dx - forwardZ * dy) * panFactor;
      st.target.x = Math.max(-PLAN_W * 0.48, Math.min(PLAN_W * 0.48, st.target.x));
      st.target.z = Math.max(-ACTIVE_H * 0.48, Math.min(ACTIVE_H * 0.48, st.target.z));
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const ps = pointerStateRef.current;
    if (!ps.isDown) return;

    if (!ps.moved && ps.button === 0 && !ps.draggingCameraId) {
      const clickedCam = raycastCameraNode(e.clientX, e.clientY);
      if (clickedCam) {
        onSelectCamera(clickedCam);
      }
    }

    ps.isDown = false;
    ps.draggingCameraId = null;
    setIsDraggingCameraId(null);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  };

  // Scroll do mouse -> Zoom suave
  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const st = orbitStateRef.current;
      const zoomFactor = e.deltaY > 0 ? 1.1 : 0.9;
      st.distance = Math.max(220, Math.min(2600, st.distance * zoomFactor));
    };

    container.addEventListener('wheel', onWheel, { passive: false });
    return () => container.removeEventListener('wheel', onWheel);
  }, []);

  // Duplo clique em um local -> Centralizar suavemente a visualização naquele ponto
  const handleDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('.cam-3d-floating-pin')) return;
    const pt = raycastGroundPoint(e.clientX, e.clientY);
    if (!pt) return;

    const st = orbitStateRef.current;
    st.target.set(pt.x, 0, pt.z);
    st.distance = Math.min(st.distance, 780);

    if (focusRingRef.current) {
      focusRingRef.current.position.set(pt.x, 6, pt.z);
      focusRingRef.current.scale.set(0.6, 0.6, 0.6);
      (focusRingRef.current.material as THREE.MeshBasicMaterial).opacity = 0.95;
    }

    onDoubleClickFocus?.(Math.round(toPlanX(pt.x)), Math.round(toPlanY(pt.z)));
  };

  const startDraggingCameraFromPin = (camId: string, e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    onSelectCamera(camId);
    if (interactionMode === 'edit-camera') {
      pointerStateRef.current = {
        button: 0,
        isDown: true,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        moved: false,
        draggingCameraId: camId,
      };
      setIsDraggingCameraId(camId);
      const stageEl = mountRef.current?.parentElement;
      if (stageEl) {
        try {
          stageEl.setPointerCapture(e.pointerId);
        } catch {
          // ignore
        }
      }
    }
  };

  return (
    <div
      className={`fentec-webgl-stage ${interactionMode === 'edit-camera' ? 'mode-edit-cam' : 'mode-navigate'} ${
        isDraggingCameraId ? 'is-dragging-cam' : ''
      }`}
      onContextMenu={(e) => e.preventDefault()}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onDoubleClick={handleDoubleClick}
    >
      {/* Canvas WebGL Three.js */}
      <div ref={mountRef} className="fentec-webgl-canvas" />

      {/* Camada de Etiquetas Arquitetônicas 3D */}
      {showArchLabels && (
        <div className="fentec-3d-labels-overlay">
          {ARCH_LABELS_3D.map((lbl) => (
            <div
              key={lbl.id}
              ref={(el) => {
                archLabelDomRefs.current[lbl.id] = el;
              }}
              className="arch-3d-floating-label"
              style={{
                display: 'none',
                borderColor: lbl.color,
              }}
            >
              <span className="arch-lbl-dot" style={{ background: lbl.color }} />
              <div className="arch-lbl-text">
                <strong>{lbl.title}</strong>
                {lbl.sub && <small>{lbl.sub}</small>}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Camada de Marcadores Compactos 3D das 6 Câmeras (sem tampar os prédios!) */}
      <div className="fentec-3d-cameras-overlay">
        {cameras.map((cam) => {
          const isSelected = cam.id === selectedCameraId;
          const tel = cam.physicalCamId ? cameraTelemetry[cam.physicalCamId] : undefined;
          const isOnline = Boolean(tel?.running);

          return (
            <div
              key={cam.id}
              ref={(el) => {
                camPinDomRefs.current[cam.id] = el;
              }}
              className={`cam-3d-floating-pin ${isSelected ? 'selected' : 'compact'} ${isOnline ? 'online' : ''} ${
                interactionMode === 'edit-camera' ? 'draggable' : ''
              }`}
              style={{
                display: 'none',
                '--cam-color': cam.color,
              } as React.CSSProperties}
              onPointerDown={(e) => startDraggingCameraFromPin(cam.id, e)}
              onClick={(e) => {
                e.stopPropagation();
                onSelectCamera(cam.id);
              }}
            >
              <div className="cam-pin-badge">
                <span className={`cam-pin-status ${isOnline ? 'live' : ''}`} />
                <strong>{cam.code}</strong>
                <span className="cam-pin-deg">{Math.round(cam.yaw)}°</span>
              </div>
              {isSelected && (
                <div className="cam-pin-meta">
                  <span>{cam.name}</span>
                  {isOnline ? (
                    <em className="cam-pin-live-count">● {tel?.people ?? 0} visíveis</em>
                  ) : (
                    <em className="cam-pin-alt">Alt: {cam.height.toFixed(1)}m · FOV {cam.fov}°</em>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};
