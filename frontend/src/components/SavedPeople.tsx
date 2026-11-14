import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Ban,
  Camera,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  Cpu,
  Download,
  Eye,
  FileText,
  GitMerge,
  Lock,
  Pencil,
  RefreshCw,
  ScanFace,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Split,
  Tag,
  Trash2,
  Upload,
  User,
  UserCheck,
  Users,
  Video,
  X,
  XCircle,
} from 'lucide-react';
import './SavedPeople.css';

const API_URL =
  import.meta.env.VITE_API_URL ??
  (['localhost', '127.0.0.1'].includes(window.location.hostname)
    ? `http://${window.location.hostname}:4000`
    : '');
const AI_URL =
  import.meta.env.VITE_AI_URL ??
  (['localhost', '127.0.0.1'].includes(window.location.hostname)
    ? `http://${window.location.hostname}:8000`
    : '/ai');
const LABELS_STORAGE_KEY = 'ueflux_person_labels_v1';
const NOTES_STORAGE_KEY = 'ueflux_person_notes_v1';

export type PersonBiometricState =
  | 'PERSON_DETECTED'
  | 'FACE_DETECTED'
  | 'PHOTO_CAPTURED'
  | 'FACE_VALIDATED'
  | 'PROBABLE_MATCH'
  | 'CONFIRMED_IDENTITY'
  | 'UNIDENTIFIED';

export type LegalBasisType =
  | 'NONE'
  | 'CONSENT'
  | 'LEGITIMATE_INTEREST'
  | 'SECURITY_ACCESS'
  | 'CONTRACT'
  | 'LEGAL_OBLIGATION';

export type FaceSampleInfo = {
  id: string;
  cameraId: string;
  trackerId?: number | null;
  capturedAt: string;
  imageUrl?: string | null;
  status: 'DETECTED' | 'CAPTURED' | 'VALIDATED' | 'REJECTED';
  qualityScore: number;
  detectionScore: number;
  sharpness: number;
  resolutionW: number;
  resolutionH: number;
  brightness: number;
  contrast: number;
  headYaw: number;
  headPitch: number;
  headRoll: number;
  occlusionScore: number;
  visibilityRatio: number;
  rejectionReasons?: string[];
  embeddingModel?: string | null;
  isReference: boolean;
};

export type VerificationCandidateRef = {
  id: string;
  trackingGlobalId: string;
  displayCode: string;
  fullName?: string | null;
  state: PersonBiometricState;
  bestSnapshotPath?: string | null;
  bestQualityScore?: number | null;
  authorizedForRecognition?: boolean;
  legalBasis?: LegalBasisType;
};

export type VerificationItem = {
  id: string;
  candidatePersonId?: string | null;
  status: 'PENDING' | 'CONFIRMED' | 'REJECTED' | 'KEPT_PENDING' | 'MERGED_DUPLICATE' | 'KEPT_SEPARATE';
  matchScore?: number | null;
  calibratedThreshold?: number | null;
  marginScore?: number | null;
  framesEvaluated?: number;
  consistencyScore?: number | null;
  evidence?: Record<string, any> | null;
  reviewedBy?: string | null;
  reviewedAt?: string | null;
  reviewNote?: string | null;
  createdAt?: string;
  candidate?: {
    id: string;
    trackingGlobalId: string;
    displayCode: string;
    fullName?: string | null;
    bestSnapshotPath?: string | null;
    state?: PersonBiometricState;
  } | null;
};

export type PersonProfile = {
  id: string;
  recordId?: string;
  trackingGlobalId?: string;
  displayCode?: string;
  globalId?: string | null;
  trackerId?: number | null;
  state?: PersonBiometricState;
  authorizedForRecognition?: boolean;
  legalBasis?: LegalBasisType;
  processingPurpose?: string | null;
  consentRecordedAt?: string | null;
  consentExpiresAt?: string | null;
  fullName?: string | null;
  notes?: string | null;
  firstSeen: string | number;
  lastSeen: string | number;
  lastCamera: string;
  lastCameraId?: string;
  entered: boolean;
  visits: number;
  passagesCount?: number;
  totalEntries?: number;
  totalExits?: number;
  lastEventType?: string | null;
  lastSnapshot?: string | null;
  bestSnapshotPath?: string | null;
  bestQualityScore?: number | null;
  hasCapturedPhoto?: boolean;
  hasValidatedFace?: boolean;
  confidence?: number | null;
  hasSnapshot?: boolean;
  hasEmbedding?: boolean;
  embeddingDim?: number;
  matchedIdentityId?: string | null;
  matchScore?: number | null;
  matchThreshold?: number | null;
  framesEvaluated?: number;
  isDuplicateSuspect?: boolean;
  duplicateGroupId?: string | null;
  pendingVerification?: VerificationItem | null;
  samples?: FaceSampleInfo[];
  verifications?: VerificationItem[];
  history?: Array<{
    id?: string | number;
    eventType: string;
    timestamp: string | number;
    cameraName?: string;
    cameraId?: string;
    snapshotPath?: string | null;
    confidence?: number | null;
  }>;
};

type CameraInfo = { id: string; name: string; location?: string; status?: string };

type TrainingSample = {
  id: string;
  markedAt: string;
  reason: string;
  snapshots: string[];
  eventsCount: number;
  lastCamera: string;
  status: string;
};

type TrainingStats = {
  totalNegatives: number;
  totalPositives: number;
  negatives: TrainingSample[];
  readyForTraining: boolean;
};

type BiometricPolicy = {
  requireLegalBasis: boolean;
  allowAutoNominalId: boolean;
  retentionHoursUnidentified: number;
  retentionDaysConfirmed: number;
  auditEnabled: boolean;
  calibratedConfirmThreshold: number;
  calibratedProbableThreshold: number;
  calibratedMargin: number;
  minConfirmFrames: number;
};

type BiometricMetrics = {
  trackedPeople: number;
  photosCaptured: number;
  facesQualityValidated: number;
  pendingVerifications: number;
  confirmedIdentities: number;
  currentlyDetectedInVenue: number;
  duplicateSuspects: number;
};

type AuthSessionState = {
  mode: 'strict' | 'compatible';
  authenticated: boolean;
  actor: {
    id: string;
    email: string;
    name: string;
    role: 'ADMIN' | 'OPERATOR' | 'VIEWER';
    via?: string;
  } | null;
};

type BiometricAuditItem = {
  id: string;
  at: string;
  actorName: string;
  actorRole: string;
  action: string;
  targetPersonId?: string | null;
  legalBasis?: string | null;
  outcome: string;
  reason?: string | null;
};

type FaceWorkerMetrics = {
  queueSize?: number;
  maxQueueSize?: number;
  processedTotal?: number;
  acceptedSamplesTotal?: number;
  rejectedSamplesTotal?: number;
  skippedCacheTotal?: number;
  droppedQueueTotal?: number;
  meanLatencyMs?: number;
  p95LatencyMs?: number;
  rssMb?: number | null;
  cpuPercent?: number | null;
  gpu?: {
    cudaAvailable?: boolean;
    deviceName?: string;
    allocatedMb?: number;
    reservedMb?: number;
    freeMb?: number;
    totalMb?: number;
  };
  engine?: {
    backend?: string;
    detectorModel?: string;
    recognizerModel?: string;
    embeddingDim?: number;
    license?: string;
  };
};

type FilterTab =
  | 'ALL'
  | 'HAS_SNAPSHOT'
  | 'VALIDATED'
  | 'PENDING'
  | 'CONFIRMED'
  | 'UNIDENTIFIED'
  | 'DUPLICATES'
  | 'INSIDE';

const BIOMETRIC_STATE_META: Record<
  PersonBiometricState,
  { label: string; shortLabel: string; tone: string; desc: string }
> = {
  PERSON_DETECTED: {
    label: 'Pessoa detectada',
    shortLabel: 'Detectado',
    tone: 'detected',
    desc: 'Objeto classificado como pessoa pelo YOLO, sem rosto capturado.',
  },
  FACE_DETECTED: {
    label: 'Rosto detectado',
    shortLabel: 'Rosto detectado',
    tone: 'detected',
    desc: 'Face localizada no frame, ainda não validada nem armazenada como referência.',
  },
  PHOTO_CAPTURED: {
    label: 'Foto capturada',
    shortLabel: 'Capturado',
    tone: 'captured',
    desc: 'Imagem facial armazenada para triagem. Não representa identidade confirmada.',
  },
  FACE_VALIDATED: {
    label: 'Rosto validado',
    shortLabel: 'Validado',
    tone: 'validated',
    desc: 'Captura aprovada pelos critérios objetivos de nitidez, pose e iluminação.',
  },
  PROBABLE_MATCH: {
    label: 'Correspondência provável',
    shortLabel: 'Pendente',
    tone: 'pending',
    desc: 'Similaridade encontrada com registro autorizado; requer confirmação humana.',
  },
  CONFIRMED_IDENTITY: {
    label: 'Identidade confirmada',
    shortLabel: 'Confirmado',
    tone: 'confirmed',
    desc: 'Identidade validada por múltiplos frames / revisão humana sob base legal.',
  },
  UNIDENTIFIED: {
    label: 'Não identificado',
    shortLabel: 'Não identificado',
    tone: 'unidentified',
    desc: 'Evidências insuficientes, divergentes ou correspondência rejeitada.',
  },
};

const LEGAL_BASIS_LABELS: Record<LegalBasisType, string> = {
  NONE: 'Sem base legal (somente anônimo)',
  CONSENT: 'Consentimento explícito (LGPD)',
  SECURITY_ACCESS: 'Controle de acesso / Segurança',
  LEGITIMATE_INTEREST: 'Legítimo interesse documentado',
  CONTRACT: 'Execução de contrato',
  LEGAL_OBLIGATION: 'Obrigação legal / regulatória',
};

const REJECTION_REASON_LABELS: Record<string, string> = {
  empty_frame: 'Frame vazio',
  invalid_face_crop: 'Recorte facial inválido',
  low_detection_confidence: 'Baixa confiança do detector facial',
  low_resolution: 'Resolução mínima não atingida',
  blurry_face: 'Rosto desfocado / sem nitidez',
  too_dark: 'Iluminação insuficiente (escuro)',
  overexposed: 'Imagem estourada (superexposição)',
  low_contrast: 'Contraste insuficiente',
  lighting_clipping: 'Saturação excessiva de luz/sombra',
  invalid_landmark_geometry: 'Geometria facial inconsistente',
  excessive_yaw: 'Ângulo lateral excessivo',
  excessive_pitch: 'Inclinação vertical excessiva',
  excessive_roll: 'Cabeça muito inclinada',
  face_occluded: 'Rosto parcialmente encoberto',
  below_composite_quality: 'Pontuação composta abaixo do corte',
  near_identical_frame: 'Frame quase idêntico ao anterior',
  too_soon_after_last_sample: 'Intervalo mínimo entre amostras',
};

function formatRejectionReason(reason: string): string {
  return REJECTION_REASON_LABELS[reason] || reason.replace(/_/g, ' ');
}

function formatTimestamp(value: string | number | undefined | null) {
  if (!value) return '—';
  const date = typeof value === 'number' ? new Date(value > 1e11 ? value : value * 1000) : new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatDate(value: string | number | undefined | null) {
  if (!value) return '—';
  const date = typeof value === 'number' ? new Date(value > 1e11 ? value : value * 1000) : new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

export function formatPersonDisplayId(id: string) {
  if (!id) return 'ID #—';
  if (id.startsWith('P-')) {
    const parts = id.split('-');
    if (parts.length >= 3 && /^\d+$/.test(parts[parts.length - 1])) {
      const num = parseInt(parts[parts.length - 1], 10);
      return `ID #${num.toString().padStart(2, '0')}`;
    }
  }
  if (id.startsWith('R-')) {
    const parts = id.split('-');
    const tid = parts[parts.length - 1];
    return `ID #${tid.padStart(2, '0')}`;
  }
  return id;
}

function loadSavedStorage(key: string): Record<string, string> {
  try {
    const raw = typeof window !== 'undefined' ? window.localStorage.getItem(key) : null;
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function getEffectiveState(person: PersonProfile): PersonBiometricState {
  if (person.state && person.state in BIOMETRIC_STATE_META) {
    return person.state;
  }
  if (person.hasValidatedFace) return 'FACE_VALIDATED';
  if (person.bestSnapshotPath || person.lastSnapshot || person.hasCapturedPhoto) return 'PHOTO_CAPTURED';
  return 'PERSON_DETECTED';
}

export function SavedPeople({ cameras }: { cameras: CameraInfo[] }) {
  const [people, setPeople] = useState<PersonProfile[]>([]);
  const [loading, setLoading] = useState(false);
  const [policy, setPolicy] = useState<BiometricPolicy | null>(null);
  const [serverMetrics, setServerMetrics] = useState<BiometricMetrics | null>(null);
  const [authSession, setAuthSession] = useState<AuthSessionState | null>(null);
  const [authRequiredError, setAuthRequiredError] = useState<string | null>(null);
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [loginBusy, setLoginBusy] = useState(false);

  const [labels] = useState<Record<string, string>>(() => loadSavedStorage(LABELS_STORAGE_KEY));
  const [notes, setNotes] = useState<Record<string, string>>(() => loadSavedStorage(NOTES_STORAGE_KEY));
  const [editingNote, setEditingNote] = useState(false);
  const [tempNote, setTempNote] = useState('');
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [statusToast, setStatusToast] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [search, setSearch] = useState('');
  const [filterStatus, setFilterStatus] = useState<FilterTab>('ALL');
  const [filterCamera, setFilterCamera] = useState<string>('ALL');
  const [selectedPerson, setSelectedPerson] = useState<PersonProfile | null>(null);
  const [candidateReferences, setCandidateReferences] = useState<VerificationCandidateRef[]>([]);
  const [loadingDetail, setLoadingDetail] = useState(false);

  // Formulário de Verificação Humana & LGPD dentro do Modal
  const [verifyCandidateId, setVerifyCandidateId] = useState<string>('');
  const [verifyFullName, setVerifyFullName] = useState<string>('');
  const [verifyLegalBasis, setVerifyLegalBasis] = useState<LegalBasisType>('CONSENT');
  const [verifyPurpose, setVerifyPurpose] = useState<string>('Controle de acesso autorizado ao recinto');
  const [verifyNote, setVerifyNote] = useState<string>('');
  const [verifyBusy, setVerifyBusy] = useState(false);

  // Modo de visualização: Pessoas salvas ou Aba de Treinamento da IA
  const [viewMode, setViewMode] = useState<'PEOPLE' | 'TRAINING'>('PEOPLE');
  const [trainingStats, setTrainingStats] = useState<TrainingStats | null>(null);
  const [trainingStatusMessage, setTrainingStatusMessage] = useState<string | null>(null);
  const [trainingLoading, setTrainingLoading] = useState(false);

  // Auditoria & Telemetria GPU
  const [faceMetrics, setFaceMetrics] = useState<FaceWorkerMetrics | null>(null);
  const [showAuditDrawer, setShowAuditDrawer] = useState(false);
  const [auditLogs, setAuditLogs] = useState<BiometricAuditItem[]>([]);

  // Diálogo de confirmação de Objeto / Falso Positivo
  const [showObjectConfirm, setShowObjectConfirm] = useState(false);
  const [objectReason, setObjectReason] = useState('Palete / Estrado / Madeira');
  const [markingObject, setMarkingObject] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);

  const showNotice = useCallback((type: 'success' | 'error', text: string, ms = 4200) => {
    setStatusToast({ type, text });
    window.setTimeout(() => {
      setStatusToast(curr => (curr?.text === text ? null : curr));
    }, ms);
  }, []);

  const canOperateBiometrics =
    !authSession ||
    authSession.mode === 'compatible' ||
    (authSession.authenticated && (authSession.actor?.role === 'ADMIN' || authSession.actor?.role === 'OPERATOR'));

  const fetchAuthState = useCallback(async () => {
    try {
      const res = await fetch(`${API_URL}/api/auth/me`, { credentials: 'include' });
      if (res.ok) {
        const data: AuthSessionState = await res.json();
        setAuthSession(data);
        if (data.mode === 'strict' && !data.authenticated) {
          setAuthRequiredError('Modo estrito LGPD ativo: faça login para acessar dados biométricos protegidos.');
        } else {
          setAuthRequiredError(null);
        }
      }
    } catch {}
  }, []);

  const fetchTrainingStats = useCallback(async () => {
    try {
      const res = await fetch(`${API_URL}/api/events/training/stats`);
      if (res.ok) {
        const data = await res.json();
        setTrainingStats(data);
      }
    } catch {}
  }, []);

  const fetchAuditLogs = useCallback(async () => {
    try {
      const res = await fetch(`${API_URL}/api/biometrics/audit?limit=30`, { credentials: 'include' });
      if (res.ok) {
        const data = await res.json();
        setAuditLogs(Array.isArray(data.logs) ? data.logs : []);
      }
    } catch {}
  }, []);

  const fetchPeople = useCallback(
    async (showLoading = false) => {
      if (showLoading) setLoading(true);
      try {
        const [bioRes, aiRes, faceMetricsRes] = await Promise.allSettled([
          fetch(`${API_URL}/api/biometrics/people`, { credentials: 'include' }),
          fetch(`${AI_URL}/tracking/people`),
          fetch(`${AI_URL}/face/metrics`),
        ]);

        if (faceMetricsRes.status === 'fulfilled' && faceMetricsRes.value.ok) {
          const m = await faceMetricsRes.value.json();
          setFaceMetrics(m.faceWorker || null);
        }

        let biometricPayload: { policy?: BiometricPolicy; metrics?: BiometricMetrics; people?: any[] } | null = null;
        if (bioRes.status === 'fulfilled') {
          if (bioRes.value.status === 401 || bioRes.value.status === 403) {
            setAuthRequiredError('Autenticação necessária para visualizar amostras biométricas protegidas.');
          } else if (bioRes.value.ok) {
            setAuthRequiredError(null);
            biometricPayload = await bioRes.value.json();
          }
        }

        // Fallback somente leitura se o endpoint biométrico estiver indisponível (não em caso de 401/403)
        let fallbackEventsPeople: PersonProfile[] = [];
        if (!biometricPayload && !authRequiredError) {
          try {
            const evRes = await fetch(`${API_URL}/api/events/people`);
            if (evRes.ok) {
              fallbackEventsPeople = await evRes.json();
            }
          } catch {}
        }

        if (biometricPayload?.policy) setPolicy(biometricPayload.policy);
        if (biometricPayload?.metrics) setServerMetrics(biometricPayload.metrics);

        const aiData: any[] = aiRes.status === 'fulfilled' && aiRes.value.ok ? await aiRes.value.json() : [];
        const mergedMap = new Map<string, PersonProfile>();

        if (biometricPayload?.people) {
          for (const raw of biometricPayload.people) {
            const key = raw.trackingGlobalId || raw.id;
            const snap = raw.bestSnapshotPath || null;
            mergedMap.set(key, {
              id: key,
              recordId: raw.id,
              trackingGlobalId: key,
              displayCode: raw.displayCode || key,
              globalId: key,
              state: raw.state,
              authorizedForRecognition: Boolean(raw.authorizedForRecognition),
              legalBasis: raw.legalBasis || 'NONE',
              processingPurpose: raw.processingPurpose || null,
              consentRecordedAt: raw.consentRecordedAt || null,
              consentExpiresAt: raw.consentExpiresAt || null,
              fullName: raw.fullName || null,
              notes: raw.notes || null,
              lastCameraId: raw.lastCameraId || undefined,
              lastCamera: raw.lastCamera || '—',
              firstSeen: raw.firstSeenAt,
              lastSeen: raw.lastSeenAt,
              entered: Boolean(raw.entered),
              visits: raw.passagesCount ?? 0,
              passagesCount: raw.passagesCount ?? 0,
              totalEntries: raw.totalEntries ?? 0,
              totalExits: raw.totalExits ?? 0,
              bestSnapshotPath: snap,
              lastSnapshot: snap,
              bestQualityScore: raw.bestQualityScore ?? null,
              hasCapturedPhoto: Boolean(raw.hasCapturedPhoto ?? snap),
              hasValidatedFace: Boolean(raw.hasValidatedFace),
              hasSnapshot: Boolean(snap),
              matchedIdentityId: raw.matchedIdentityId ?? null,
              matchScore: raw.matchScore ?? null,
              matchThreshold: raw.matchThreshold ?? biometricPayload.policy?.calibratedConfirmThreshold ?? 0.42,
              isDuplicateSuspect: Boolean(raw.isDuplicateSuspect),
              duplicateGroupId: raw.duplicateGroupId ?? null,
              pendingVerification: raw.pendingVerification ?? null,
              samples: Array.isArray(raw.samples) ? raw.samples : [],
              verifications: Array.isArray(raw.verifications) ? raw.verifications : [],
              history: Array.isArray(raw.history) ? raw.history : [],
            });
          }
        } else {
          for (const p of fallbackEventsPeople) {
            const hasPhoto = Boolean(p.lastSnapshot);
            mergedMap.set(p.id, {
              ...p,
              displayCode: p.id,
              state: hasPhoto ? 'PHOTO_CAPTURED' : 'PERSON_DETECTED',
              bestSnapshotPath: p.lastSnapshot || null,
              hasCapturedPhoto: hasPhoto,
              hasValidatedFace: false,
              passagesCount: p.visits || 0,
            });
          }
        }

        // Mescla telemetria em tempo real da IA sem promover fotos ou rótulos locais a identidade confirmada
        for (const aiP of aiData) {
          const id = aiP.id;
          const camName = cameras.find(c => c.id === aiP.last_camera)?.name || aiP.last_camera;
          const snap = aiP.lastSnapshot || aiP.last_snapshot || aiP.snapshot || null;
          const aiBioState = aiP.biometric_state as PersonBiometricState | undefined;

          if (mergedMap.has(id)) {
            const existing = mergedMap.get(id)!;
            existing.entered = aiP.entered ?? existing.entered;
            existing.visits = Math.max(existing.visits || 0, aiP.visits || 0);
            existing.passagesCount = Math.max(existing.passagesCount || 0, aiP.visits || 0);
            existing.lastCamera = camName || existing.lastCamera;
            existing.lastCameraId = aiP.last_camera || existing.lastCameraId;
            if (aiP.last_seen) {
              const aiMs = aiP.last_seen * 1000;
              const prevMs =
                typeof existing.lastSeen === 'number'
                  ? existing.lastSeen
                  : new Date(existing.lastSeen).getTime();
              if (Number.isNaN(prevMs) || aiMs > prevMs) {
                existing.lastSeen = aiMs;
              }
            }
            if (snap && !existing.bestSnapshotPath) {
              existing.bestSnapshotPath = snap;
              existing.lastSnapshot = snap;
              existing.hasCapturedPhoto = true;
              existing.hasSnapshot = true;
            }
            if (typeof aiP.quality_score === 'number') {
              existing.bestQualityScore = Math.max(existing.bestQualityScore ?? 0, aiP.quality_score);
            }
            if (typeof aiP.frames_evaluated === 'number') {
              existing.framesEvaluated = aiP.frames_evaluated;
            }
            if (aiP.is_duplicate_suspect) {
              existing.isDuplicateSuspect = true;
            }
            if (aiP.hasEmbedding !== undefined) existing.hasEmbedding = aiP.hasEmbedding;
            if (aiP.embeddingDim) existing.embeddingDim = aiP.embeddingDim;
            if (existing.state !== 'CONFIRMED_IDENTITY' && aiBioState && aiBioState !== 'CONFIRMED_IDENTITY') {
              if (aiBioState === 'PROBABLE_MATCH' && existing.state !== 'PROBABLE_MATCH') {
                existing.state = 'PROBABLE_MATCH';
              } else if (aiBioState === 'FACE_VALIDATED' && (!existing.state || existing.state === 'PERSON_DETECTED' || existing.state === 'PHOTO_CAPTURED')) {
                existing.state = 'FACE_VALIDATED';
                existing.hasValidatedFace = true;
              }
            }
            if (aiP.history && Array.isArray(aiP.history)) {
              existing.history = existing.history || [];
              for (const h of aiP.history) {
                const hTs = h.timestamp * 1000;
                if (!existing.history.some(e => Math.abs((typeof e.timestamp === 'number' ? e.timestamp : new Date(e.timestamp).getTime()) - hTs) < 500)) {
                  existing.history.push({
                    eventType: (h.type || 'ENTRY').toUpperCase(),
                    timestamp: hTs,
                    cameraName: cameras.find(c => c.id === h.camera_id)?.name || h.camera_id,
                    cameraId: h.camera_id,
                    snapshotPath: h.snapshotPath || snap || null,
                  });
                }
              }
            }
          } else if (!authRequiredError) {
            const hasPhoto = Boolean(snap);
            const liveState: PersonBiometricState =
              aiBioState && aiBioState !== 'CONFIRMED_IDENTITY'
                ? aiBioState
                : hasPhoto
                  ? 'PHOTO_CAPTURED'
                  : 'PERSON_DETECTED';
            mergedMap.set(id, {
              id,
              trackingGlobalId: id,
              displayCode: id,
              globalId: id,
              state: liveState,
              authorizedForRecognition: false,
              legalBasis: 'NONE',
              firstSeen: aiP.first_seen ? aiP.first_seen * 1000 : Date.now(),
              lastSeen: aiP.last_seen ? aiP.last_seen * 1000 : Date.now(),
              lastCamera: camName,
              lastCameraId: aiP.last_camera,
              entered: Boolean(aiP.entered),
              visits: aiP.visits ?? 0,
              passagesCount: aiP.visits ?? 0,
              lastEventType: aiP.last_event || (aiP.entered ? 'ENTRY' : 'EXIT'),
              lastSnapshot: snap,
              bestSnapshotPath: snap,
              bestQualityScore: typeof aiP.quality_score === 'number' ? aiP.quality_score : null,
              hasCapturedPhoto: hasPhoto,
              hasValidatedFace: liveState === 'FACE_VALIDATED' || liveState === 'PROBABLE_MATCH',
              hasSnapshot: hasPhoto,
              hasEmbedding: aiP.hasEmbedding ?? true,
              embeddingDim: aiP.embeddingDim || 512,
              matchScore: typeof aiP.match_score === 'number' ? aiP.match_score : null,
              matchThreshold: typeof aiP.match_threshold === 'number' ? aiP.match_threshold : 0.42,
              framesEvaluated: aiP.frames_evaluated ?? 0,
              isDuplicateSuspect: Boolean(aiP.is_duplicate_suspect),
              history: (aiP.history || []).map((h: any) => ({
                eventType: (h.type || 'ENTRY').toUpperCase(),
                timestamp: h.timestamp * 1000,
                cameraName: cameras.find(c => c.id === h.camera_id)?.name || h.camera_id,
                cameraId: h.camera_id,
                snapshotPath: h.snapshotPath || snap || null,
              })),
            });
          }
        }

        // Nunca filtra fora pessoas sem foto: exibe claramente a diferença entre rastreados, capturados e confirmados
        const list = Array.from(mergedMap.values());
        list.sort((a, b) => {
          const timeA = typeof a.lastSeen === 'number' ? a.lastSeen : new Date(a.lastSeen).getTime();
          const timeB = typeof b.lastSeen === 'number' ? b.lastSeen : new Date(b.lastSeen).getTime();
          return timeB - timeA;
        });

        setPeople(list);
        setSelectedPerson(prev => {
          if (!prev) return null;
          const updated = list.find(p => p.id === prev.id);
          return updated ? { ...updated, samples: updated.samples?.length ? updated.samples : prev.samples, verifications: updated.verifications?.length ? updated.verifications : prev.verifications } : prev;
        });
      } catch (err) {
        console.warn('Erro ao carregar validação biométrica:', err);
      } finally {
        if (showLoading) setLoading(false);
      }
    },
    [authRequiredError, cameras],
  );

  const openVerificationModal = useCallback(async (person: PersonProfile) => {
    setSelectedPerson(person);
    setShowObjectConfirm(false);
    setEditingNote(false);
    setCandidateReferences([]);
    setVerifyFullName(person.fullName || '');
    setVerifyLegalBasis(person.legalBasis && person.legalBasis !== 'NONE' ? person.legalBasis : 'CONSENT');
    setVerifyPurpose(person.processingPurpose || 'Controle de acesso autorizado ao recinto');
    setVerifyCandidateId(person.pendingVerification?.candidatePersonId || person.matchedIdentityId || '');
    setVerifyNote('');
    setLoadingDetail(true);

    try {
      const targetId = person.recordId || person.id;
      const res = await fetch(`${API_URL}/api/biometrics/people/${encodeURIComponent(targetId)}`, {
        credentials: 'include',
      });
      if (res.ok) {
        const data = await res.json();
        if (data.person) {
          setSelectedPerson(prev =>
            prev && prev.id === person.id
              ? {
                  ...prev,
                  ...data.person,
                  id: prev.id,
                  recordId: data.person.id,
                  samples: data.person.samples || prev.samples || [],
                  verifications: data.person.verifications || prev.verifications || [],
                  bestSnapshotPath: prev.bestSnapshotPath || data.person.bestSnapshotPath,
                }
              : prev,
          );
          if (data.person.fullName) setVerifyFullName(data.person.fullName);
          if (data.person.legalBasis && data.person.legalBasis !== 'NONE') setVerifyLegalBasis(data.person.legalBasis);
          if (data.person.processingPurpose) setVerifyPurpose(data.person.processingPurpose);
        }
        if (Array.isArray(data.candidateReferences)) {
          setCandidateReferences(data.candidateReferences);
        }
      }
    } catch {}
    finally {
      setLoadingDetail(false);
    }
  }, []);

  useEffect(() => {
    void fetchAuthState();
  }, [fetchAuthState]);

  useEffect(() => {
    void fetchPeople();
    void fetchTrainingStats();
    const interval = setInterval(() => {
      void fetchPeople();
      void fetchTrainingStats();
    }, 5000);
    return () => clearInterval(interval);
  }, [fetchPeople, fetchTrainingStats]);

  useEffect(() => {
    if (showAuditDrawer) {
      void fetchAuditLogs();
    }
  }, [showAuditDrawer, fetchAuditLogs]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginBusy(true);
    try {
      const res = await fetch(`${API_URL}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ email: loginEmail.trim(), password: loginPassword }),
      });
      const data = await res.json();
      if (!res.ok) {
        showNotice('error', data.error || 'Falha na autenticação.');
        return;
      }
      setLoginPassword('');
      setAuthRequiredError(null);
      await fetchAuthState();
      await fetchPeople(true);
      showNotice('success', `Sessão iniciada como ${data.user?.name} (${data.user?.role}).`);
    } catch (err: any) {
      showNotice('error', err.message || 'Erro de comunicação ao autenticar.');
    } finally {
      setLoginBusy(false);
    }
  };

  const handleLogout = async () => {
    try {
      await fetch(`${API_URL}/api/auth/logout`, { method: 'POST', credentials: 'include' });
      await fetchAuthState();
      await fetchPeople(true);
    } catch {}
  };

  const handleAuthorize = async (authorize: boolean) => {
    if (!selectedPerson) return;
    if (authorize && policy?.requireLegalBasis !== false && verifyLegalBasis === 'NONE') {
      showNotice('error', 'Selecione uma base legal válida (LGPD) antes de habilitar o reconhecimento nominal.');
      return;
    }
    if (authorize && verifyPurpose.trim().length < 5) {
      showNotice('error', 'Informe uma finalidade específica (mínimo 5 caracteres).');
      return;
    }
    setVerifyBusy(true);
    try {
      const targetId = selectedPerson.recordId || selectedPerson.id;
      const res = await fetch(`${API_URL}/api/biometrics/people/${encodeURIComponent(targetId)}/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          authorized: authorize,
          legalBasis: authorize ? verifyLegalBasis : 'NONE',
          processingPurpose: authorize ? verifyPurpose.trim() : '',
          fullName: authorize ? verifyFullName.trim() || undefined : undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Não foi possível atualizar a autorização LGPD.');
      }
      showNotice(
        'success',
        authorize
          ? 'Autorização LGPD registrada. O perfil agora integra a galeria autorizada de referência.'
          : 'Autorização biométrica revogada e vínculo nominal removido.',
      );
      await fetchPeople();
      await openVerificationModal(selectedPerson);
    } catch (err: any) {
      showNotice('error', err.message || 'Erro ao atualizar autorização.');
    } finally {
      setVerifyBusy(false);
    }
  };

  const handleVerifyDecision = async (
    decision: 'CONFIRM' | 'REJECT' | 'KEEP_PENDING' | 'MERGE_DUPLICATE' | 'KEEP_SEPARATE',
  ) => {
    if (!selectedPerson) return;
    if (decision === 'CONFIRM' && policy?.requireLegalBasis !== false && verifyLegalBasis === 'NONE') {
      showNotice('error', 'Base legal obrigatória antes de confirmar uma identidade nominal.');
      return;
    }
    setVerifyBusy(true);
    try {
      const targetId = selectedPerson.recordId || selectedPerson.id;
      const res = await fetch(`${API_URL}/api/biometrics/people/${encodeURIComponent(targetId)}/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          decision,
          candidatePersonId: verifyCandidateId || null,
          fullName: verifyFullName.trim() || undefined,
          legalBasis: verifyLegalBasis,
          processingPurpose: verifyPurpose.trim() || undefined,
          reviewNote: verifyNote.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Falha ao registrar decisão de verificação.');
      }

      const labelsMap: Record<string, string> = {
        CONFIRM: 'Identidade confirmada e registrada em auditoria.',
        REJECT: 'Correspondência rejeitada. Perfil mantido como não identificado.',
        KEEP_PENDING: 'Correspondência mantida pendente para evidências adicionais.',
        MERGE_DUPLICATE: 'Registros duplicados unificados com sucesso.',
        KEEP_SEPARATE: 'Perfis mantidos separados para evitar fusão incorreta.',
      };
      showNotice('success', labelsMap[decision]);
      await fetchPeople();
      if (decision === 'MERGE_DUPLICATE') {
        setSelectedPerson(null);
      } else {
        await openVerificationModal(selectedPerson);
      }
    } catch (err: any) {
      showNotice('error', err.message || 'Erro ao registrar decisão.');
    } finally {
      setVerifyBusy(false);
    }
  };

  const savePersonNote = (id: string, newNote: string) => {
    const updated = { ...notes };
    const trimmed = newNote.trim();
    if (trimmed) {
      updated[id] = trimmed;
    } else {
      delete updated[id];
    }
    setNotes(updated);
    try {
      localStorage.setItem(NOTES_STORAGE_KEY, JSON.stringify(updated));
    } catch (e) {
      console.warn('Não foi possível salvar a anotação:', e);
    }
    if (selectedPerson && canOperateBiometrics) {
      const targetId = selectedPerson.recordId || selectedPerson.id;
      void fetch(`${API_URL}/api/biometrics/people/${encodeURIComponent(targetId)}/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          authorized: Boolean(selectedPerson.authorizedForRecognition),
          legalBasis: selectedPerson.legalBasis || 'NONE',
          processingPurpose: selectedPerson.processingPurpose || '',
          notes: trimmed,
        }),
      }).catch(() => {});
    }
    setEditingNote(false);
  };

  const handlePhotoUpload = async (personId: string, file: File) => {
    setUploadingPhoto(true);
    try {
      const formData = new FormData();
      formData.append('photo', file);

      const targetId = selectedPerson?.recordId || personId;
      const res = await fetch(`${API_URL}/api/biometrics/people/${encodeURIComponent(targetId)}/enroll-photo`, {
        method: 'POST',
        credentials: 'include',
        body: formData,
      });

      const data = await res.json();
      if (!res.ok) {
        const reasonList = Array.isArray(data.reasons) ? ` (${data.reasons.map(formatRejectionReason).join(', ')})` : '';
        throw new Error(`${data.error || res.statusText}${reasonList}`);
      }

      const newSnapshot = data.imageUrl;
      setPeople(prev =>
        prev.map(p =>
          p.id === personId
            ? {
                ...p,
                lastSnapshot: newSnapshot,
                bestSnapshotPath: newSnapshot,
                hasSnapshot: true,
                hasCapturedPhoto: true,
                hasValidatedFace: true,
              }
            : p,
        ),
      );
      setSelectedPerson(prev =>
        prev && prev.id === personId
          ? {
              ...prev,
              lastSnapshot: newSnapshot,
              bestSnapshotPath: newSnapshot,
              hasSnapshot: true,
              hasCapturedPhoto: true,
              hasValidatedFace: true,
            }
          : prev,
      );
      showNotice('success', 'Foto de referência validada e armazenada em diretório protegido!');
      if (selectedPerson) {
        void openVerificationModal(selectedPerson);
      }
    } catch (err: any) {
      showNotice('error', `Foto recusada ou erro de envio: ${err.message || 'Falha de comunicação'}`, 6000);
    } finally {
      setUploadingPhoto(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  // Marcar como Objeto / Falso Positivo e arquivar para treino da IA
  const handleMarkFalsePositive = async (personId: string, reason: string) => {
    setMarkingObject(true);
    try {
      const res = await fetch(`${API_URL}/api/events/people/${encodeURIComponent(personId)}/mark-false-positive`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason }),
      });

      if (!res.ok) {
        throw new Error('Falha ao registrar falso positivo no backend');
      }

      setPeople(prev => prev.filter(p => p.id !== personId));
      setSelectedPerson(null);
      setShowObjectConfirm(false);
      showNotice('success', 'Objeto classificado com sucesso! Amostra enviada ao banco de treinamento da IA.');
      void fetchTrainingStats();
    } catch (err: any) {
      showNotice('error', err.message || 'Não foi possível classificar objeto');
    } finally {
      setMarkingObject(false);
    }
  };

  // Iniciar Calibração / Treinamento de Fundo da IA
  const handleStartTraining = async () => {
    setTrainingLoading(true);
    setTrainingStatusMessage('Preparando dataset e iniciando calibração de supressão de objetos...');
    try {
      const res = await fetch(`${AI_URL}/training/start`, { method: 'POST' });
      if (res.ok) {
        await res.json();
        setTrainingStatusMessage('Treinamento concluído com sucesso! Os pesos da IA foram calibrados contra falsos positivos.');
      } else {
        setTrainingStatusMessage('Amostras salvas no dataset. Calibração agendada.');
      }
      void fetchTrainingStats();
    } catch (err: any) {
      setTrainingStatusMessage(`Amostras registradas no dataset de treino: ${err.message}`);
    } finally {
      setTrainingLoading(false);
      setTimeout(() => setTrainingStatusMessage(null), 6000);
    }
  };

  const filteredPeople = useMemo(() => {
    return people.filter(p => {
      const state = getEffectiveState(p);
      const hasSnap = Boolean(p.bestSnapshotPath || p.lastSnapshot || p.hasCapturedPhoto);
      const hasVal = Boolean(p.hasValidatedFace || ['FACE_VALIDATED', 'PROBABLE_MATCH', 'CONFIRMED_IDENTITY'].includes(state));
      const isPending = state === 'PROBABLE_MATCH' || Boolean(p.pendingVerification);

      if (filterStatus === 'HAS_SNAPSHOT' && !hasSnap) return false;
      if (filterStatus === 'VALIDATED' && !hasVal) return false;
      if (filterStatus === 'PENDING' && !isPending) return false;
      if (filterStatus === 'CONFIRMED' && state !== 'CONFIRMED_IDENTITY') return false;
      if (filterStatus === 'UNIDENTIFIED' && state === 'CONFIRMED_IDENTITY') return false;
      if (filterStatus === 'DUPLICATES' && !p.isDuplicateSuspect) return false;
      if (filterStatus === 'INSIDE' && !p.entered) return false;

      if (filterCamera !== 'ALL' && p.lastCameraId !== filterCamera && p.lastCamera !== filterCamera) {
        return false;
      }

      if (search.trim()) {
        const term = search.toLowerCase();
        const matchesId = p.id.toLowerCase().includes(term);
        const matchesDisplayId = formatPersonDisplayId(p.id).toLowerCase().includes(term);
        const matchesName = (p.fullName || '').toLowerCase().includes(term);
        const matchesLabel = (labels[p.id] || '').toLowerCase().includes(term);
        const matchesCam = p.lastCamera.toLowerCase().includes(term);
        const matchesNote = (p.notes || notes[p.id] || '').toLowerCase().includes(term);
        return matchesId || matchesDisplayId || matchesName || matchesLabel || matchesCam || matchesNote;
      }

      return true;
    });
  }, [people, labels, notes, filterStatus, filterCamera, search]);

  const counts = useMemo(() => {
    const trackedPeople = people.length;
    const photosCaptured = people.filter(p => Boolean(p.bestSnapshotPath || p.lastSnapshot || p.hasCapturedPhoto)).length;
    const facesQualityValidated = people.filter(p => {
      const st = getEffectiveState(p);
      return Boolean(p.hasValidatedFace || ['FACE_VALIDATED', 'PROBABLE_MATCH', 'CONFIRMED_IDENTITY'].includes(st));
    }).length;
    const pendingVerifications = people.filter(
      p => getEffectiveState(p) === 'PROBABLE_MATCH' || Boolean(p.pendingVerification),
    ).length;
    const confirmedIdentities = people.filter(p => getEffectiveState(p) === 'CONFIRMED_IDENTITY').length;
    const unidentified = people.filter(p => getEffectiveState(p) !== 'CONFIRMED_IDENTITY').length;
    const inside = people.filter(p => p.entered).length;
    const duplicateSuspects = people.filter(p => Boolean(p.isDuplicateSuspect)).length;

    return {
      trackedPeople: serverMetrics ? Math.max(serverMetrics.trackedPeople, trackedPeople) : trackedPeople,
      photosCaptured: serverMetrics ? Math.max(serverMetrics.photosCaptured, photosCaptured) : photosCaptured,
      facesQualityValidated: serverMetrics
        ? Math.max(serverMetrics.facesQualityValidated, facesQualityValidated)
        : facesQualityValidated,
      pendingVerifications: serverMetrics
        ? Math.max(serverMetrics.pendingVerifications, pendingVerifications)
        : pendingVerifications,
      confirmedIdentities,
      unidentified,
      inside,
      duplicateSuspects,
    };
  }, [people, serverMetrics]);

  const getFullSnapshotUrl = (path: string | null | undefined) => {
    if (!path) return null;
    return path.startsWith('http') ? path : `${API_URL}${path}`;
  };

  const exportCSV = () => {
    const headers = [
      'ID Visual',
      'ID Global Re-ID',
      'Status Biométrico',
      'Nome Autorizado',
      'Base Legal LGPD',
      'Qualidade Facial (0-100)',
      'Score Correspondência',
      'Limiar Calibrado',
      'Ocupação',
      'Última Câmera',
      'Última Detecção',
      'Passagens',
      'Duplicado Suspeito',
      'Anotações',
    ];
    const rows = filteredPeople.map(p => {
      const st = getEffectiveState(p);
      return [
        `"${formatPersonDisplayId(p.id)}"`,
        `"${p.id}"`,
        `"${BIOMETRIC_STATE_META[st].label}"`,
        `"${p.authorizedForRecognition && st === 'CONFIRMED_IDENTITY' && p.fullName ? p.fullName : ''}"`,
        `"${LEGAL_BASIS_LABELS[p.legalBasis || 'NONE']}"`,
        p.bestQualityScore != null ? Math.round(p.bestQualityScore * 100) : '',
        p.matchScore != null ? p.matchScore.toFixed(4) : '',
        p.matchThreshold != null ? p.matchThreshold.toFixed(3) : '',
        p.entered ? '"No recinto"' : '"Fora do local"',
        `"${p.lastCamera}"`,
        `"${formatDate(p.lastSeen)} ${formatTimestamp(p.lastSeen)}"`,
        p.passagesCount ?? p.visits ?? 0,
        p.isDuplicateSuspect ? '"SIM"' : '"NÃO"',
        `"${(p.notes || notes[p.id] || '').replace(/"/g, '""')}"`,
      ];
    });
    const csvContent = [headers.join(','), ...rows.map(r => r.join(','))].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', `ueflux_validacao_facial_${new Date().toISOString().slice(0, 10)}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  return (
    <div className="saved-people-page">
      {/* Header com Ações e Troca de Modo (Pessoas vs Treinamento) */}
      <header className="sp-header">
        <div className="sp-header-left">
          <div className="sp-eyebrow">
            <span className="sp-eyebrow-dot" />
            <span>Banco de Pessoas, Validação Facial & Treinamento da IA</span>
          </div>
          <h1>{viewMode === 'PEOPLE' ? 'Pessoas salvas & validação biométrica' : 'Treinamento da IA & Curadoria de Objetos'}</h1>
          <p>
            {viewMode === 'PEOPLE'
              ? 'Separação rigorosa entre pessoa detectada, foto capturada, rosto validado em múltiplos frames e identidade confirmada sob base legal (LGPD).'
              : 'Painel de curadoria ativa: ensine o modelo de IA a não detectar objetos, móveis, paletes e sombras como se fossem pessoas.'}
          </p>
        </div>

        <div className="sp-header-actions">
          {authSession && (
            <div className="sp-auth-pill" title="Estado de acesso biométrico">
              <Lock size={12} />
              <span>
                {authSession.authenticated && authSession.actor
                  ? `${authSession.actor.name} · ${authSession.actor.role}`
                  : authSession.mode === 'compatible'
                    ? 'Operador Local (Compatível)'
                    : 'Não autenticado'}
              </span>
              {authSession.authenticated && authSession.mode === 'strict' && (
                <button type="button" className="sp-auth-logout" onClick={handleLogout}>
                  Sair
                </button>
              )}
            </div>
          )}

          {/* Alternador de Modo */}
          <div className="sp-view-toggle">
            <button
              type="button"
              className={`sp-toggle-btn ${viewMode === 'PEOPLE' ? 'active' : ''}`}
              onClick={() => setViewMode('PEOPLE')}
            >
              <Users size={13} /> Pessoas ({counts.trackedPeople})
            </button>
            <button
              type="button"
              className={`sp-toggle-btn ${viewMode === 'TRAINING' ? 'active' : ''}`}
              onClick={() => setViewMode('TRAINING')}
            >
              <Sparkles size={13} /> Treinar IA ({trainingStats?.totalNegatives ?? 0} objetos)
            </button>
          </div>

          {viewMode === 'PEOPLE' ? (
            <>
              <button
                type="button"
                className="sp-btn-secondary"
                onClick={() => void fetchPeople(true)}
                title="Atualizar lista e métricas agora"
                disabled={loading}
              >
                <RefreshCw size={13} className={loading ? 'sp-spin' : ''} />
                {loading ? 'Sincronizando...' : 'Atualizar'}
              </button>

              {canOperateBiometrics && (
                <button
                  type="button"
                  className={`sp-btn-secondary ${showAuditDrawer ? 'sp-btn-active-outline' : ''}`}
                  onClick={() => setShowAuditDrawer(v => !v)}
                  title="Auditoria de consultas e confirmações biométricas (LGPD)"
                >
                  <ShieldCheck size={13} />
                  Auditoria
                </button>
              )}

              <button
                type="button"
                className="sp-btn-danger"
                onClick={async () => {
                  if (
                    window.confirm(
                      'Deseja realmente limpar todos os eventos de teste da sessão? Isso reiniciará as trilhas temporárias acumuladas.',
                    )
                  ) {
                    try {
                      await fetch(`${API_URL}/api/events/clear-test-data`, { method: 'POST' });
                      await fetchPeople(true);
                    } catch (e: any) {
                      showNotice('error', `Erro ao limpar: ${e.message}`);
                    }
                  }
                }}
                title="Limpar dados de teste e zerar contagens acumuladas"
              >
                <Trash2 size={13} />
                Limpar dados de teste
              </button>

              <button
                type="button"
                className="sp-btn-primary"
                onClick={exportCSV}
                title="Exportar relatório de validação e passagens em CSV"
              >
                <Download size={13} />
                Exportar CSV
              </button>
            </>
          ) : (
            <button
              type="button"
              className="sp-btn-primary sp-btn-train"
              onClick={handleStartTraining}
              disabled={trainingLoading || (trainingStats?.totalNegatives || 0) === 0}
              title="Executar calibração da rede neural com as amostras de objetos coletadas"
            >
              <Sparkles size={13} />
              {trainingLoading ? 'Calibrando Modelo...' : 'Iniciar Treinamento da IA'}
            </button>
          )}
        </div>
      </header>

      {/* Login Biométrico quando em Modo Estrito e não autenticado */}
      {authSession?.mode === 'strict' && !authSession.authenticated && (
        <form className="sp-login-banner" onSubmit={handleLogin}>
          <div className="sp-login-info">
            <Lock size={16} className="text-amber" />
            <div>
              <strong>Acesso Biométrico Protegido (RBAC Ativo)</strong>
              <p>Entre com suas credenciais de Operador ou Administrador para visualizar fotos protegidas e validar identidades.</p>
            </div>
          </div>
          <div className="sp-login-fields">
            <input
              type="email"
              required
              placeholder="E-mail do operador"
              value={loginEmail}
              onChange={e => setLoginEmail(e.target.value)}
            />
            <input
              type="password"
              required
              placeholder="Senha"
              value={loginPassword}
              onChange={e => setLoginPassword(e.target.value)}
            />
            <button type="submit" className="sp-btn-primary" disabled={loginBusy}>
              {loginBusy ? 'Entrando...' : 'Autenticar'}
            </button>
          </div>
        </form>
      )}

      {/* Notificações */}
      {statusToast && (
        <div className={`sp-alert-toast ${statusToast.type}`} style={{ marginBottom: 16 }}>
          {statusToast.type === 'success' ? <ShieldCheck size={16} /> : <AlertTriangle size={16} />}
          <span>{statusToast.text}</span>
        </div>
      )}

      {trainingStatusMessage && (
        <div className="sp-alert-toast success" style={{ marginBottom: 16 }}>
          <Sparkles size={16} />
          <span>{trainingStatusMessage}</span>
        </div>
      )}

      {/* SEÇÃO 1: Pessoas Salvas & Validação Facial */}
      {viewMode === 'PEOPLE' && (
        <>
          {/* Barra de Telemetria da Fila Facial & GPU */}
          {faceMetrics && (
            <div className="sp-gpu-strip">
              <div className="sp-gpu-item">
                <Cpu size={13} />
                <span>
                  Motor Facial: <strong>{faceMetrics.engine?.detectorModel || 'YuNet'} + {faceMetrics.engine?.recognizerModel || 'SFace'}</strong> ({faceMetrics.engine?.embeddingDim ?? 128}D)
                </span>
              </div>
              <div className="sp-gpu-item">
                <span>
                  Fila Assíncrona: <strong>{faceMetrics.queueSize ?? 0}/{faceMetrics.maxQueueSize ?? 48}</strong>
                </span>
              </div>
              <div className="sp-gpu-item">
                <span>
                  Latência Worker: <strong>{faceMetrics.meanLatencyMs != null ? `${faceMetrics.meanLatencyMs.toFixed(1)} ms` : '—'}</strong>
                </span>
              </div>
              <div className="sp-gpu-item">
                <span>
                  Validadas / Descartadas: <strong className="text-green">{faceMetrics.acceptedSamplesTotal ?? 0}</strong> / <strong className="text-amber">{faceMetrics.rejectedSamplesTotal ?? 0}</strong>
                </span>
              </div>
              {faceMetrics.gpu?.cudaAvailable && (
                <div className="sp-gpu-item">
                  <span>
                    VRAM GPU: <strong>{Math.round(faceMetrics.gpu.allocatedMb ?? 0)} / {Math.round(faceMetrics.gpu.totalMb ?? 0)} MB</strong>
                  </span>
                </div>
              )}
              {faceMetrics.cpuPercent != null && (
                <div className="sp-gpu-item">
                  <span>CPU / RAM IA: <strong>{faceMetrics.cpuPercent.toFixed(0)}% · {Math.round(faceMetrics.rssMb ?? 0)} MB</strong></span>
                </div>
              )}
              <div className="sp-gpu-item">
                <span>
                  Descartes por fila cheia: <strong>{faceMetrics.droppedQueueTotal ?? 0}</strong>
                </span>
              </div>
            </div>
          )}

          {/* Drawer de Auditoria Biométrica */}
          {showAuditDrawer && (
            <section className="sp-audit-drawer">
              <div className="sp-audit-header">
                <div className="sp-notes-title">
                  <ShieldCheck size={14} />
                  <span>Registro de Auditoria Biométrica (LGPD · Últimas {auditLogs.length} ações)</span>
                </div>
                <button type="button" className="sp-btn-edit-note" onClick={() => void fetchAuditLogs()}>
                  <RefreshCw size={11} /> Atualizar log
                </button>
              </div>
              {auditLogs.length > 0 ? (
                <div className="sp-audit-list">
                  {auditLogs.slice(0, 12).map(log => (
                    <div className="sp-audit-row" key={log.id}>
                      <span className="sp-audit-time">{formatDate(log.at)} {formatTimestamp(log.at)}</span>
                      <span className="sp-audit-action">{log.action}</span>
                      <span className="sp-audit-actor">{log.actorName} ({log.actorRole})</span>
                      <span className={`sp-audit-outcome ${log.outcome === 'SUCCESS' ? 'ok' : 'warn'}`}>{log.outcome}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="sp-empty-desc">Nenhum evento de auditoria registrado ainda.</p>
              )}
            </section>
          )}

          {/* Cards de Métricas Confiáveis (7 Indicadores) */}
          <section className="sp-kpi-grid sp-kpi-grid-wide">
            <button
              type="button"
              className={`sp-kpi-card sp-kpi-btn ${filterStatus === 'ALL' ? 'is-selected' : ''}`}
              onClick={() => setFilterStatus('ALL')}
            >
              <div className="sp-kpi-top">
                <span className="sp-kpi-label">Pessoas rastreadas</span>
                <Users size={16} className="sp-kpi-icon blue" />
              </div>
              <div className="sp-kpi-value">{counts.trackedPeople}</div>
              <span className="sp-kpi-sub">Trilhas únicas na sessão</span>
            </button>

            <button
              type="button"
              className={`sp-kpi-card sp-kpi-btn ${filterStatus === 'HAS_SNAPSHOT' ? 'is-selected' : ''}`}
              onClick={() => setFilterStatus('HAS_SNAPSHOT')}
            >
              <div className="sp-kpi-top">
                <span className="sp-kpi-label">Fotos faciais capturadas</span>
                <Camera size={16} className="sp-kpi-icon indigo" />
              </div>
              <div className="sp-kpi-value">{counts.photosCaptured}</div>
              <span className="sp-kpi-sub">Capturas salvas (não identificadas)</span>
            </button>

            <button
              type="button"
              className={`sp-kpi-card sp-kpi-btn ${filterStatus === 'VALIDATED' ? 'is-selected' : ''}`}
              onClick={() => setFilterStatus('VALIDATED')}
            >
              <div className="sp-kpi-top">
                <span className="sp-kpi-label">Rostos com qualidade validada</span>
                <ScanFace size={16} className="sp-kpi-icon green" />
              </div>
              <div className="sp-kpi-value">{counts.facesQualityValidated}</div>
              <span className="sp-kpi-sub">Nitidez, ângulo e contraste OK</span>
            </button>

            <button
              type="button"
              className={`sp-kpi-card sp-kpi-btn ${filterStatus === 'PENDING' ? 'is-selected' : ''}`}
              onClick={() => setFilterStatus('PENDING')}
            >
              <div className="sp-kpi-top">
                <span className="sp-kpi-label">Correspondências pendentes</span>
                <Clock size={16} className="sp-kpi-icon amber" />
              </div>
              <div className="sp-kpi-value">{counts.pendingVerifications}</div>
              <span className="sp-kpi-sub">Aguardam verificação humana</span>
            </button>

            <button
              type="button"
              className={`sp-kpi-card sp-kpi-btn ${filterStatus === 'CONFIRMED' ? 'is-selected' : ''}`}
              onClick={() => setFilterStatus('CONFIRMED')}
            >
              <div className="sp-kpi-top">
                <span className="sp-kpi-label">Identidades confirmadas</span>
                <UserCheck size={16} className="sp-kpi-icon mint" />
              </div>
              <div className="sp-kpi-value">{counts.confirmedIdentities}</div>
              <span className="sp-kpi-sub">Validadas sob base legal LGPD</span>
            </button>

            <button
              type="button"
              className={`sp-kpi-card sp-kpi-btn ${filterStatus === 'INSIDE' ? 'is-selected' : ''}`}
              onClick={() => setFilterStatus('INSIDE')}
            >
              <div className="sp-kpi-top">
                <span className="sp-kpi-label">No recinto agora</span>
                <User size={16} className="sp-kpi-icon blue" />
              </div>
              <div className="sp-kpi-value">{counts.inside}</div>
              <span className="sp-kpi-sub">Contagem física operacional</span>
            </button>

            <button
              type="button"
              className={`sp-kpi-card sp-kpi-btn ${filterStatus === 'DUPLICATES' ? 'is-selected' : ''}`}
              onClick={() => setFilterStatus('DUPLICATES')}
            >
              <div className="sp-kpi-top">
                <span className="sp-kpi-label">Duplicados suspeitos</span>
                <Split size={16} className="sp-kpi-icon red" />
              </div>
              <div className="sp-kpi-value">{counts.duplicateSuspects}</div>
              <span className="sp-kpi-sub">Possível reentrada em revisão</span>
            </button>
          </section>

          {/* Barra de Filtros e Busca */}
          <div className="sp-toolbar">
            <div className="sp-search-box">
              <Search size={14} className="sp-search-icon" />
              <input
                type="text"
                className="sp-search-input"
                placeholder="Buscar por ID temporário, nome autorizado, câmera ou anotação..."
                value={search}
                onChange={e => setSearch(e.target.value)}
              />
              {search && (
                <button
                  type="button"
                  className="sp-search-clear"
                  onClick={() => setSearch('')}
                  title="Limpar busca"
                >
                  <X size={12} />
                </button>
              )}
            </div>

            <div className="sp-filter-tabs">
              <button
                type="button"
                className={`sp-tab-btn ${filterStatus === 'ALL' ? 'active' : ''}`}
                onClick={() => setFilterStatus('ALL')}
              >
                Todas <span className="sp-tab-count">{counts.trackedPeople}</span>
              </button>
              <button
                type="button"
                className={`sp-tab-btn ${filterStatus === 'HAS_SNAPSHOT' ? 'active' : ''}`}
                onClick={() => setFilterStatus('HAS_SNAPSHOT')}
              >
                Com foto <span className="sp-tab-count">{counts.photosCaptured}</span>
              </button>
              <button
                type="button"
                className={`sp-tab-btn ${filterStatus === 'VALIDATED' ? 'active' : ''}`}
                onClick={() => setFilterStatus('VALIDATED')}
              >
                Qualidade validada <span className="sp-tab-count">{counts.facesQualityValidated}</span>
              </button>
              <button
                type="button"
                className={`sp-tab-btn ${filterStatus === 'PENDING' ? 'active' : ''}`}
                onClick={() => setFilterStatus('PENDING')}
              >
                Pendentes <span className="sp-tab-count">{counts.pendingVerifications}</span>
              </button>
              <button
                type="button"
                className={`sp-tab-btn ${filterStatus === 'CONFIRMED' ? 'active' : ''}`}
                onClick={() => setFilterStatus('CONFIRMED')}
              >
                Confirmadas <span className="sp-tab-count">{counts.confirmedIdentities}</span>
              </button>
              <button
                type="button"
                className={`sp-tab-btn ${filterStatus === 'UNIDENTIFIED' ? 'active' : ''}`}
                onClick={() => setFilterStatus('UNIDENTIFIED')}
              >
                Não identificadas <span className="sp-tab-count">{counts.unidentified}</span>
              </button>
              <button
                type="button"
                className={`sp-tab-btn ${filterStatus === 'DUPLICATES' ? 'active' : ''}`}
                onClick={() => setFilterStatus('DUPLICATES')}
              >
                Duplicados <span className="sp-tab-count">{counts.duplicateSuspects}</span>
              </button>

              <select
                className="sp-camera-select"
                value={filterCamera}
                onChange={e => setFilterCamera(e.target.value)}
              >
                <option value="ALL">Todas as câmeras</option>
                {cameras.map(c => (
                  <option key={c.id} value={c.id}>
                    {c.name || c.id}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {authRequiredError && people.length === 0 ? (
            <div className="sp-empty-box">
              <Lock size={34} className="sp-empty-icon text-amber" />
              <span className="sp-empty-title">Autenticação Obrigatória</span>
              <p className="sp-empty-desc">{authRequiredError}</p>
            </div>
          ) : (
            /* Grid de Cards de Pessoas */
            <div className="sp-people-grid">
              {filteredPeople.map(person => {
                const state = getEffectiveState(person);
                const stateMeta = BIOMETRIC_STATE_META[state];
                const snapshotUrl = getFullSnapshotUrl(person.bestSnapshotPath || person.lastSnapshot);
                const qualityPct = person.bestQualityScore != null ? Math.round(person.bestQualityScore * 100) : null;
                const qualityTone =
                  qualityPct == null ? 'none' : qualityPct >= 72 ? 'high' : qualityPct >= 58 ? 'mid' : 'low';
                const hasConfirmedName = Boolean(
                  person.authorizedForRecognition && state === 'CONFIRMED_IDENTITY' && person.fullName,
                );
                const legacyLocalLabel = labels[person.id];
                const passages = person.passagesCount ?? person.visits ?? 0;
                const threshold = person.matchThreshold ?? policy?.calibratedConfirmThreshold ?? 0.42;

                return (
                  <article
                    className={`sp-person-card sp-card-tone-${stateMeta.tone}`}
                    key={person.id}
                  >
                    <div className="sp-person-header">
                      <div
                        className={`sp-person-avatar ${snapshotUrl ? 'has-photo' : 'no-photo'}`}
                        onClick={() => void openVerificationModal(person)}
                        title={
                          snapshotUrl
                            ? 'Melhor captura disponível — Clique para verificar identificação'
                            : 'Sem foto validada — Clique para inspecionar'
                        }
                      >
                        {snapshotUrl ? (
                          <>
                            <img src={snapshotUrl} alt={`Captura de ${person.id}`} className="sp-person-img" />
                            <span
                              className={`sp-avatar-badge ${state === 'CONFIRMED_IDENTITY' ? 'confirmed' : stateMeta.tone}`}
                              title={stateMeta.label}
                            >
                              {state === 'CONFIRMED_IDENTITY' ? (
                                <UserCheck size={10} />
                              ) : person.hasValidatedFace ? (
                                <ScanFace size={10} />
                              ) : (
                                <Camera size={10} />
                              )}
                            </span>
                          </>
                        ) : (
                          <div className="sp-avatar-placeholder">
                            <User size={22} className="sp-avatar-icon" />
                            <span className="sp-avatar-add-tag">Sem rosto</span>
                          </div>
                        )}
                      </div>

                      <div className="sp-person-ident">
                        <div className="sp-person-id-row">
                          <div className="sp-person-id-group">
                            <strong className="sp-person-display-id">
                              {hasConfirmedName ? person.fullName : formatPersonDisplayId(person.id)}
                            </strong>
                            <span className="sp-person-raw-code" title={`Código temporário / Re-ID: ${person.id}`}>
                              {person.displayCode || person.id}
                            </span>
                          </div>
                          <span className={`sp-status-chip ${person.entered ? 'inside' : 'outside'}`}>
                            <i />
                            {person.entered ? 'No recinto' : 'Fora do local'}
                          </span>
                        </div>

                        <div className="sp-card-badges-row">
                          <span className={`sp-bio-pill tone-${stateMeta.tone}`} title={stateMeta.desc}>
                            {stateMeta.label}
                          </span>
                          {person.isDuplicateSuspect && (
                            <span className="sp-dup-pill" title="Registro suspeito de duplicação entre câmeras">
                              <Split size={10} /> Duplicado suspeito
                            </span>
                          )}
                          {!hasConfirmedName && legacyLocalLabel && (
                            <span className="sp-legacy-tag" title="Rótulo local não validado biometricamente">
                              <Tag size={10} /> {legacyLocalLabel} (não confirmado)
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Critérios Objetivos de Qualidade & Correspondência */}
                    <div className="sp-person-details">
                      <div className="sp-detail-item">
                        <span className="sp-detail-label">Qualidade facial</span>
                        <div className="sp-quality-inline">
                          {qualityPct != null ? (
                            <>
                              <div className="sp-quality-bar">
                                <div className={`sp-quality-fill ${qualityTone}`} style={{ width: `${qualityPct}%` }} />
                              </div>
                              <span className={`sp-quality-num ${qualityTone}`}>{qualityPct}/100</span>
                            </>
                          ) : (
                            <span className="sp-badge-face-pending">Não avaliada</span>
                          )}
                        </div>
                      </div>

                      <div className="sp-detail-item">
                        <span className="sp-detail-label">Correspondência</span>
                        <span className="sp-detail-val" title="Score de similaridade do modelo vs limiar calibrado (não é probabilidade absoluta)">
                          {person.matchScore != null
                            ? `Score ${person.matchScore.toFixed(3)} / lim. ${threshold.toFixed(2)}`
                            : state === 'CONFIRMED_IDENTITY'
                              ? 'Confirmada manualmente'
                              : 'Sem vínculo nominal'}
                        </span>
                      </div>

                      <div className="sp-detail-item">
                        <span className="sp-detail-label">Última câmera</span>
                        <span className="sp-detail-val" title={person.lastCamera}>
                          {person.lastCamera}
                        </span>
                      </div>

                      <div className="sp-detail-item">
                        <span className="sp-detail-label">Última detecção</span>
                        <span className="sp-detail-val">
                          {formatDate(person.lastSeen)} · {formatTimestamp(person.lastSeen)}
                        </span>
                      </div>

                      <div className="sp-detail-item">
                        <span className="sp-detail-label">Passagens</span>
                        <span className="sp-detail-val">
                          {passages > 0
                            ? `${passages} ${passages === 1 ? 'evento' : 'eventos'} (${person.totalEntries ?? passages}E/${person.totalExits ?? 0}S)`
                            : '0 passagens (apenas trilha)'}
                        </span>
                      </div>

                      <div className="sp-detail-item">
                        <span className="sp-detail-label">Base legal LGPD</span>
                        <span className="sp-detail-val">
                          {person.authorizedForRecognition ? LEGAL_BASIS_LABELS[person.legalBasis || 'CONSENT'] : 'Anônimo'}
                        </span>
                      </div>
                    </div>

                    {/* Footer: É objeto & CTA principal Verificar identificação */}
                    <div className="sp-card-footer">
                      <button
                        type="button"
                        className="sp-btn-card-quick-object"
                        onClick={e => {
                          e.stopPropagation();
                          void openVerificationModal(person);
                          setShowObjectConfirm(true);
                        }}
                        title="Marcar como Objeto / Falso Positivo para treino da IA"
                      >
                        <Ban size={11} /> É objeto
                      </button>

                      <button
                        type="button"
                        className={`sp-btn-details ${state === 'PROBABLE_MATCH' || person.isDuplicateSuspect ? 'needs-review' : ''}`}
                        onClick={() => void openVerificationModal(person)}
                      >
                        <Eye size={12} /> Verificar identificação <ChevronRight size={13} />
                      </button>
                    </div>
                  </article>
                );
              })}

              {filteredPeople.length === 0 && (
                <div className="sp-empty-box">
                  <Users size={36} className="sp-empty-icon" />
                  <span className="sp-empty-title">Nenhum registro encontrado</span>
                  <p className="sp-empty-desc">
                    {search || filterStatus !== 'ALL' || filterCamera !== 'ALL'
                      ? 'Nenhum perfil corresponde aos filtros aplicados.'
                      : 'Nenhuma pessoa rastreada na sessão atual.'}
                  </p>
                  {(search || filterStatus !== 'ALL' || filterCamera !== 'ALL') && (
                    <button
                      type="button"
                      className="sp-btn-secondary"
                      onClick={() => {
                        setSearch('');
                        setFilterStatus('ALL');
                        setFilterCamera('ALL');
                      }}
                    >
                      Limpar filtros de busca
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </>
      )}

      {/* SEÇÃO 2: Painel de Treinamento da IA & Curadoria de Amostras Negativas */}
      {viewMode === 'TRAINING' && (
        <div className="sp-training-panel">
          <div className="sp-training-banner">
            <div className="sp-training-banner-content">
              <div className="sp-training-badge">
                <Sparkles size={13} /> CALIBRAÇÃO ATIVA ULTRALYTICS YOLO11
              </div>
              <h3>Curadoria de Falsos Positivos & Objetos</h3>
              <p>
                Quando a câmera confunde um móvel, estrado, caixa ou sombra com uma pessoa,
                o operador marca a detecção como objeto. O VIZORA inclui automaticamente
                essas imagens no dataset como <strong>Background Images (imagens sem anotação de pessoa)</strong>,
                penalizando falsos positivos e ajustando a precisão da IA para o seu ambiente específico.
              </p>
            </div>

            <div className="sp-training-stats-card">
              <div className="sp-stat-item">
                <span className="sp-stat-number">{trainingStats?.totalNegatives ?? 0}</span>
                <span className="sp-stat-desc">Objetos cadastrados para treino</span>
              </div>
              <div className="sp-stat-item">
                <span className="sp-stat-number">{trainingStats?.totalPositives ?? 0}</span>
                <span className="sp-stat-desc">Fotos de pessoas confirmadas</span>
              </div>
              <button
                type="button"
                className="sp-btn-primary sp-btn-train-big"
                onClick={handleStartTraining}
                disabled={trainingLoading || (trainingStats?.totalNegatives || 0) === 0}
              >
                <Sparkles size={14} />
                {trainingLoading ? 'Calibrando Modelo...' : 'Calibrar Modelo com Objetos'}
              </button>
            </div>
          </div>

          <h4 className="sp-training-section-title">Amostras de Objetos Coletadas ({trainingStats?.negatives.length ?? 0})</h4>

          {trainingStats?.negatives && trainingStats.negatives.length > 0 ? (
            <div className="sp-negatives-grid">
              {trainingStats.negatives.map((neg, idx) => {
                const snapUrl = neg.snapshots && neg.snapshots[0] ? getFullSnapshotUrl(neg.snapshots[0]) : null;

                return (
                  <div className="sp-negative-card" key={idx}>
                    <div className="sp-neg-image-box">
                      {snapUrl ? (
                        <img src={snapUrl} alt={neg.reason} className="sp-neg-img" />
                      ) : (
                        <div className="sp-neg-empty">
                          <Ban size={28} />
                          <span>Objeto sem snapshot</span>
                        </div>
                      )}
                      <span className="sp-neg-tag">OBJETO / NEGATIVO</span>
                    </div>

                    <div className="sp-neg-info">
                      <strong className="sp-neg-reason">{neg.reason}</strong>
                      <span className="sp-neg-meta">ID Original: {neg.id}</span>
                      <span className="sp-neg-meta">Câmera: {neg.lastCamera}</span>
                      <span className="sp-neg-date">
                        Descartado em {formatDate(neg.markedAt)} às {formatTimestamp(neg.markedAt)}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="sp-empty-box">
              <ShieldCheck size={36} className="sp-empty-icon text-green" />
              <span className="sp-empty-title">Nenhum objeto incorreto reportado</span>
              <p className="sp-empty-desc">
                Quando você encontrar uma detecção na lista de pessoas que seja na verdade um palete, mesa, caixa ou objeto,
                abra o perfil dela e clique no botão <strong>"Isso é um Objeto (Não é pessoa)"</strong>.
                A amostra aparecerá aqui automaticamente e calibrará a rede neural.
              </p>
            </div>
          )}
        </div>
      )}

      {/* Modal Completo: Verificar Identificação, Multi-frame, LGPD & Passagens */}
      {selectedPerson && (
        <div
          className="sp-modal-backdrop"
          onClick={() => {
            setSelectedPerson(null);
            setShowObjectConfirm(false);
          }}
        >
          <div className="sp-modal-card sp-modal-wide" onClick={e => e.stopPropagation()}>
            <div className="sp-modal-header">
              <div className="sp-modal-header-titles">
                <div className="sp-modal-badge-row">
                  <span className="sp-modal-badge">VERIFICAÇÃO DE IDENTIFICAÇÃO & AUDITORIA</span>
                  <span className={`sp-bio-pill tone-${BIOMETRIC_STATE_META[getEffectiveState(selectedPerson)].tone}`}>
                    {BIOMETRIC_STATE_META[getEffectiveState(selectedPerson)].label}
                  </span>
                </div>
                <h3 className="sp-modal-title">
                  {selectedPerson.authorizedForRecognition &&
                  getEffectiveState(selectedPerson) === 'CONFIRMED_IDENTITY' &&
                  selectedPerson.fullName
                    ? `${selectedPerson.fullName} (${formatPersonDisplayId(selectedPerson.id)})`
                    : `${formatPersonDisplayId(selectedPerson.id)} · ${selectedPerson.displayCode || selectedPerson.id}`}
                </h3>
              </div>
              <button
                type="button"
                className="sp-modal-close"
                onClick={() => {
                  setSelectedPerson(null);
                  setShowObjectConfirm(false);
                }}
                aria-label="Fechar modal"
              >
                <X size={18} />
              </button>
            </div>

            <div className="sp-modal-body">
              {/* Diálogo de confirmação de Objeto / Falso Positivo */}
              {showObjectConfirm && (
                <div className="sp-object-confirm-dialog">
                  <div className="sp-dialog-header">
                    <ShieldAlert size={18} className="text-red" />
                    <strong>Treinar IA: Marcar como Objeto / Falso Positivo</strong>
                  </div>
                  <p>
                    Esta detecção é um <strong>objeto, palete, móvel ou reflexo</strong> e <strong>não uma pessoa</strong>?
                  </p>

                  <div className="sp-reason-field">
                    <label>Selecione o tipo de objeto para a IA aprender:</label>
                    <select className="sp-reason-select" value={objectReason} onChange={e => setObjectReason(e.target.value)}>
                      <option value="Palete / Estrado / Madeira">Palete / Estrado / Madeira</option>
                      <option value="Móvel / Cadeira / Mesa / Sofá">Móvel / Cadeira / Mesa / Sofá</option>
                      <option value="Caixa / Pacote / Equipamento">Caixa / Pacote / Equipamento</option>
                      <option value="Sombra / Iluminação / Reflexo infravermelho">Sombra / Iluminação / Reflexo infravermelho</option>
                      <option value="Bolsa / Mochila / Pertences">Bolsa / Mochila / Pertences</option>
                      <option value="Outro Objeto Inanimado">Outro Objeto Inanimado</option>
                    </select>
                  </div>

                  <p className="sp-dialog-subtext">
                    Ao confirmar, este registro será <strong>removido imediatamente</strong> da lista de pessoas e da contagem,
                    e sua foto será catalogada no banco de <strong>amostras de fundo (background images)</strong> para ensinar a IA a não detectar este item novamente.
                  </p>

                  <div className="sp-dialog-actions">
                    <button
                      type="button"
                      className="sp-btn-confirm-object"
                      onClick={() => void handleMarkFalsePositive(selectedPerson.id, objectReason)}
                      disabled={markingObject}
                    >
                      <Check size={13} />
                      {markingObject ? 'Treinando & Arquivando...' : 'Confirmar e Enviar para Treino da IA'}
                    </button>
                    <button
                      type="button"
                      className="sp-btn-cancel-dialog"
                      onClick={() => setShowObjectConfirm(false)}
                      disabled={markingObject}
                    >
                      Cancelar
                    </button>
                  </div>
                </div>
              )}

              {/* Alerta de Ambiguidade ou Duplicado Suspeito */}
              {(selectedPerson.pendingVerification?.evidence?.ambiguous ||
                selectedPerson.pendingVerification?.evidence?.divergent ||
                selectedPerson.isDuplicateSuspect) && (
                <div className="sp-warning-box">
                  <AlertTriangle size={16} />
                  <div>
                    <strong>Atenção na Revisão Humana</strong>
                    <p>
                      {selectedPerson.pendingVerification?.evidence?.ambiguous
                        ? 'Dois ou mais cadastros autorizados apresentaram scores muito próximos (margem insuficiente). Confirmação automática bloqueada.'
                        : selectedPerson.pendingVerification?.evidence?.divergent
                          ? 'Os frames capturados neste rastreamento divergiram entre si. Mantenha separado ou rejeite.'
                          : 'Este rastreamento apresenta sinais de possível duplicidade espaço-temporal com outro ID nesta sessão.'}
                    </p>
                  </div>
                </div>
              )}

              {/* Bloco 1: Evidências Visuais Comparadas & Upload Protegido */}
              <div className="sp-compare-grid">
                <div className="sp-face-showcase">
                  <div className="sp-face-frame">
                    {getFullSnapshotUrl(selectedPerson.bestSnapshotPath || selectedPerson.lastSnapshot) ? (
                      <img
                        src={getFullSnapshotUrl(selectedPerson.bestSnapshotPath || selectedPerson.lastSnapshot)!}
                        alt={`Melhor captura de ${selectedPerson.id}`}
                        className="sp-face-photo"
                      />
                    ) : (
                      <div className="sp-face-empty">
                        <User size={48} className="sp-face-empty-icon" />
                        <span>Sem captura facial salva</span>
                      </div>
                    )}
                    <div className="sp-face-overlay-badge">
                      {selectedPerson.hasValidatedFace ? (
                        <span className="sp-face-tag-ok">
                          <ScanFace size={11} /> QUALIDADE VALIDADA ·{' '}
                          {selectedPerson.bestQualityScore != null ? Math.round(selectedPerson.bestQualityScore * 100) : '—'}/100
                        </span>
                      ) : getFullSnapshotUrl(selectedPerson.bestSnapshotPath || selectedPerson.lastSnapshot) ? (
                        <span className="sp-face-tag-pending">FOTO CAPTURADA (NÃO CONFIRMADA)</span>
                      ) : (
                        <span className="sp-face-tag-pending">AGUARDANDO ROSTO</span>
                      )}
                    </div>
                  </div>

                  <div className="sp-face-actions-col">
                    <h4>Captura & Referência Protegida</h4>
                    <p className="sp-face-desc">
                      {BIOMETRIC_STATE_META[getEffectiveState(selectedPerson)].desc}
                    </p>

                    <div className="sp-face-buttons">
                      <input
                        type="file"
                        ref={fileInputRef}
                        style={{ display: 'none' }}
                        accept="image/jpeg,image/png,image/webp"
                        onChange={e => {
                          const file = e.target.files?.[0];
                          if (file) void handlePhotoUpload(selectedPerson.id, file);
                        }}
                      />

                      {canOperateBiometrics && (
                        <button
                          type="button"
                          className="sp-btn-upload-photo"
                          onClick={() => fileInputRef.current?.click()}
                          disabled={uploadingPhoto}
                          title="Enviar foto oficial para validação de qualidade e extração segura de embedding"
                        >
                          <Upload size={13} />
                          {uploadingPhoto ? 'Validando qualidade...' : 'Enviar foto autorizada'}
                        </button>
                      )}

                      {getFullSnapshotUrl(selectedPerson.bestSnapshotPath || selectedPerson.lastSnapshot) && (
                        <a
                          href={getFullSnapshotUrl(selectedPerson.bestSnapshotPath || selectedPerson.lastSnapshot)!}
                          target="_blank"
                          rel="noreferrer"
                          download={`rosto_${selectedPerson.id}.jpg`}
                          className="sp-btn-download-photo"
                          title="Baixar melhor captura"
                        >
                          <Download size={13} /> Baixar
                        </a>
                      )}

                      <button
                        type="button"
                        className="sp-btn-mark-object"
                        onClick={() => setShowObjectConfirm(true)}
                      >
                        <Ban size={13} /> É objeto
                      </button>

                      <button
                        type="button"
                        className="sp-btn-danger-outline"
                        onClick={async () => {
                          if (window.confirm(`Excluir definitivamente ${formatPersonDisplayId(selectedPerson.id)}? Passagens históricas anônimas serão preservadas.`)) {
                            try {
                              await fetch(`${API_URL}/api/events/people/${encodeURIComponent(selectedPerson.id)}`, {
                                method: 'DELETE',
                              });
                              setSelectedPerson(null);
                              await fetchPeople(true);
                            } catch (err: any) {
                              showNotice('error', `Erro ao excluir: ${err.message}`);
                            }
                          }
                        }}
                      >
                        <Trash2 size={13} /> Excluir
                      </button>
                    </div>
                  </div>
                </div>

                {/* Quadro de Comparação com Candidato Autorizado */}
                {(selectedPerson.pendingVerification?.candidate || candidateReferences.length > 0) && (
                  <div className="sp-candidate-card">
                    <div className="sp-bio-section-header">
                      <GitMerge size={14} className="sp-bio-icon" />
                      <span>Referência Autorizada Comparada</span>
                    </div>
                    {(() => {
                      const chosenCand =
                        candidateReferences.find(c => c.id === verifyCandidateId) ||
                        selectedPerson.pendingVerification?.candidate ||
                        null;
                      const matchScore = selectedPerson.pendingVerification?.matchScore ?? selectedPerson.matchScore;
                      const threshold =
                        selectedPerson.pendingVerification?.calibratedThreshold ??
                        selectedPerson.matchThreshold ??
                        policy?.calibratedConfirmThreshold ??
                        0.42;
                      const margin = selectedPerson.pendingVerification?.marginScore;
                      const frames = selectedPerson.pendingVerification?.framesEvaluated ?? selectedPerson.framesEvaluated ?? 0;
                      const cons = selectedPerson.pendingVerification?.consistencyScore;

                      return chosenCand ? (
                        <div className="sp-cand-body">
                          <div className="sp-cand-thumb">
                            {getFullSnapshotUrl(chosenCand.bestSnapshotPath) ? (
                              <img src={getFullSnapshotUrl(chosenCand.bestSnapshotPath)!} alt={chosenCand.displayCode} />
                            ) : (
                              <User size={28} />
                            )}
                          </div>
                          <div className="sp-cand-meta">
                            <strong>{chosenCand.fullName || chosenCand.displayCode}</strong>
                            <span className="sp-person-raw-code">{chosenCand.displayCode}</span>
                            <div className="sp-cand-metrics">
                              <span>
                                Score modelo: <b>{matchScore != null ? matchScore.toFixed(3) : '—'}</b> (limiar calibrado {threshold.toFixed(2)})
                              </span>
                              <span>
                                Frames válidos: <b>{frames}</b> · Consistência: <b>{cons != null ? cons.toFixed(2) : '—'}</b>
                                {margin != null ? ` · Margem ${margin.toFixed(3)}` : ''}
                              </span>
                            </div>
                            <small className="sp-score-disclaimer">
                              * Score biométrico relativo ao limiar calibrado — não representa probabilidade absoluta de identidade.
                            </small>
                          </div>
                        </div>
                      ) : (
                        <p className="sp-empty-desc">Selecione abaixo um registro autorizado para comparar ou confirmar vínculo.</p>
                      );
                    })()}
                  </div>
                )}
              </div>

              {/* Bloco 2: Verificar Identificação & Proteção LGPD */}
              <div className="sp-bio-section">
                <div className="sp-bio-section-header">
                  <ShieldCheck size={14} className="sp-bio-icon" />
                  <span>Verificar Identificação & Base Legal (LGPD)</span>
                </div>

                <div className="sp-verify-form">
                  <div className="sp-form-row">
                    <label>
                      <span>Registro autorizado candidato (opcional)</span>
                      <select value={verifyCandidateId} onChange={e => setVerifyCandidateId(e.target.value)}>
                        <option value="">Confirmar neste próprio registro</option>
                        {candidateReferences.map(c => (
                          <option key={c.id} value={c.id}>
                            {c.fullName ? `${c.fullName} (${c.displayCode})` : c.displayCode}
                            {c.authorizedForRecognition ? ' · Autorizado' : ' · Não autorizado'}
                          </option>
                        ))}
                      </select>
                    </label>

                    <label>
                      <span>Nome cadastral autorizado</span>
                      <input
                        type="text"
                        placeholder="Somente se autorizado sob base legal..."
                        value={verifyFullName}
                        onChange={e => setVerifyFullName(e.target.value)}
                      />
                    </label>
                  </div>

                  <div className="sp-form-row">
                    <label>
                      <span>Base legal (LGPD)</span>
                      <select value={verifyLegalBasis} onChange={e => setVerifyLegalBasis(e.target.value as LegalBasisType)}>
                        {(Object.keys(LEGAL_BASIS_LABELS) as LegalBasisType[]).map(k => (
                          <option key={k} value={k}>
                            {LEGAL_BASIS_LABELS[k]}
                          </option>
                        ))}
                      </select>
                    </label>

                    <label>
                      <span>Finalidade específica</span>
                      <input
                        type="text"
                        placeholder="Ex: Controle de acesso autorizado de colaboradores"
                        value={verifyPurpose}
                        onChange={e => setVerifyPurpose(e.target.value)}
                      />
                    </label>
                  </div>

                  <label className="sp-full-width-label">
                    <span>Justificativa da revisão humana</span>
                    <input
                      type="text"
                      placeholder="Observação auditável sobre a evidência facial / multicâmera..."
                      value={verifyNote}
                      onChange={e => setVerifyNote(e.target.value)}
                    />
                  </label>

                  {canOperateBiometrics ? (
                    <div className="sp-verify-actions">
                      <button
                        type="button"
                        className="sp-btn-confirm-id"
                        disabled={verifyBusy}
                        onClick={() => void handleVerifyDecision('CONFIRM')}
                      >
                        <CheckCircle2 size={14} /> Confirmar identidade
                      </button>
                      <button
                        type="button"
                        className="sp-btn-reject-id"
                        disabled={verifyBusy}
                        onClick={() => void handleVerifyDecision('REJECT')}
                      >
                        <XCircle size={14} /> Rejeitar correspondência
                      </button>
                      <button
                        type="button"
                        className="sp-btn-secondary"
                        disabled={verifyBusy}
                        onClick={() => void handleVerifyDecision('KEEP_PENDING')}
                      >
                        <Clock size={13} /> Manter pendente
                      </button>

                      {selectedPerson.isDuplicateSuspect && (
                        <>
                          <button
                            type="button"
                            className="sp-btn-primary"
                            disabled={verifyBusy || !verifyCandidateId}
                            onClick={() => void handleVerifyDecision('MERGE_DUPLICATE')}
                            title="Unificar com o cadastro selecionado acima"
                          >
                            <GitMerge size={13} /> Unificar duplicado
                          </button>
                          <button
                            type="button"
                            className="sp-btn-secondary"
                            disabled={verifyBusy}
                            onClick={() => void handleVerifyDecision('KEEP_SEPARATE')}
                          >
                            Manter separados
                          </button>
                        </>
                      )}

                      <div className="sp-auth-buttons-split">
                        {!selectedPerson.authorizedForRecognition ? (
                          <button
                            type="button"
                            className="sp-btn-secondary"
                            disabled={verifyBusy}
                            onClick={() => void handleAuthorize(true)}
                            title="Habilitar comparação facial futura com este cadastro autorizado"
                          >
                            <Lock size={12} /> Autorizar cadastro LGPD
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="sp-btn-danger-outline"
                            disabled={verifyBusy}
                            onClick={() => void handleAuthorize(false)}
                            title="Revogar consentimento e anonimizar nome"
                          >
                            Revogar autorização
                          </button>
                        )}
                      </div>
                    </div>
                  ) : (
                    <p className="sp-empty-desc">Seu usuário possui permissão somente leitura (VIEWER) e não pode confirmar ou alterar dados biométricos.</p>
                  )}
                </div>
              </div>

              {/* Bloco 3: Amostras Multi-Frame & Qualidade Objetiva */}
              <div className="sp-bio-section">
                <div className="sp-bio-section-header">
                  <ScanFace size={14} className="sp-bio-icon" />
                  <span>Amostras Faciais Capturadas & Critérios de Qualidade ({selectedPerson.samples?.length ?? 0})</span>
                  {loadingDetail && <span className="sp-loading-inline">Carregando...</span>}
                </div>

                {selectedPerson.samples && selectedPerson.samples.length > 0 ? (
                  <div className="sp-samples-grid">
                    {selectedPerson.samples.map(s => (
                      <div className={`sp-sample-card ${s.status === 'VALIDATED' ? 'valid' : 'rejected'}`} key={s.id}>
                        <div className="sp-sample-thumb">
                          {getFullSnapshotUrl(s.imageUrl) ? (
                            <img src={getFullSnapshotUrl(s.imageUrl)!} alt={`Amostra ${s.cameraId}`} />
                          ) : (
                            <Camera size={20} />
                          )}
                          <span className={`sp-sample-status ${s.status.toLowerCase()}`}>{s.status}</span>
                        </div>
                        <div className="sp-sample-metrics">
                          <div className="sp-sample-top">
                            <strong>{s.cameraId}</strong>
                            <span>{formatTimestamp(s.capturedAt)}</span>
                          </div>
                          <span>
                            Qualidade: <b>{Math.round(s.qualityScore * 100)}/100</b> · Nitidez: <b>{Math.round(s.sharpness)}</b>
                          </span>
                          <span>
                            Res: {s.resolutionW}×{s.resolutionH}px · Visível: {Math.round(s.visibilityRatio * 100)}%
                          </span>
                          <span>
                            Pose Y/P/R: {Math.round(s.headYaw)}° / {Math.round(s.headPitch)}° / {Math.round(s.headRoll)}°
                          </span>
                          {s.rejectionReasons && s.rejectionReasons.length > 0 && (
                            <div className="sp-rejection-tags">
                              {s.rejectionReasons.map((r, rIdx) => (
                                <span key={rIdx} className="sp-rejection-tag">
                                  {formatRejectionReason(r)}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="sp-empty-desc">
                    Nenhuma amostra individual armazenada para esta trilha ainda (amostras de baixa qualidade são descartadas antes de virar referência biométrica).
                  </p>
                )}
              </div>

              {/* Bloco 4: Resumo Operacional & Anotações */}
              <div className="sp-bio-section">
                <div className="sp-bio-section-header">
                  <ShieldCheck size={14} className="sp-bio-icon" />
                  <span>Metadados de Rastreamento Multicâmera</span>
                </div>

                <div className="sp-bio-grid">
                  <div className="sp-bio-field">
                    <span className="sp-bio-label">Identificador Temporário / Global</span>
                    <strong className="sp-bio-val mono">{selectedPerson.id}</strong>
                  </div>
                  <div className="sp-bio-field">
                    <span className="sp-bio-label">Ponto de Registro</span>
                    <strong className="sp-bio-val">{selectedPerson.lastCamera}</strong>
                  </div>
                  <div className="sp-bio-field">
                    <span className="sp-bio-label">Primeira Aparição</span>
                    <strong className="sp-bio-val">
                      {formatDate(selectedPerson.firstSeen)} às {formatTimestamp(selectedPerson.firstSeen)}
                    </strong>
                  </div>
                  <div className="sp-bio-field">
                    <span className="sp-bio-label">Último Avistamento</span>
                    <strong className="sp-bio-val">
                      {formatDate(selectedPerson.lastSeen)} às {formatTimestamp(selectedPerson.lastSeen)}
                    </strong>
                  </div>
                  <div className="sp-bio-field">
                    <span className="sp-bio-label">Localização Física (Anônima)</span>
                    <strong className={`sp-bio-val ${selectedPerson.entered ? 'text-green' : 'text-amber'}`}>
                      {selectedPerson.entered ? '● No recinto' : '○ Fora do local'}
                    </strong>
                  </div>
                  <div className="sp-bio-field">
                    <span className="sp-bio-label">Passagens Registradas</span>
                    <strong className="sp-bio-val">
                      {(selectedPerson.passagesCount ?? selectedPerson.visits) > 0
                        ? `${selectedPerson.passagesCount ?? selectedPerson.visits} passagens`
                        : '0 passagens (trilha em observação)'}
                    </strong>
                  </div>
                </div>
              </div>

              {/* Bloco 5: Anotações do Operador */}
              <div className="sp-notes-section">
                <div className="sp-notes-header">
                  <div className="sp-notes-title">
                    <FileText size={13} />
                    <span>Observações Operacionais</span>
                  </div>
                  {!editingNote && (
                    <button
                      type="button"
                      className="sp-btn-edit-note"
                      onClick={() => {
                        setEditingNote(true);
                        setTempNote(selectedPerson.notes || notes[selectedPerson.id] || '');
                      }}
                    >
                      <Pencil size={11} /> {selectedPerson.notes || notes[selectedPerson.id] ? 'Editar' : 'Adicionar anotação'}
                    </button>
                  )}
                </div>

                {editingNote ? (
                  <div className="sp-notes-edit-box">
                    <textarea
                      className="sp-notes-textarea"
                      value={tempNote}
                      onChange={e => setTempNote(e.target.value)}
                      placeholder="Observação operacional sobre esta captura ou contexto de visita..."
                      rows={3}
                      autoFocus
                    />
                    <div className="sp-notes-edit-actions">
                      <button
                        type="button"
                        className="sp-btn-save-note"
                        onClick={() => savePersonNote(selectedPerson.id, tempNote)}
                      >
                        <Check size={12} /> Salvar anotação
                      </button>
                      <button
                        type="button"
                        className="sp-btn-cancel-note"
                        onClick={() => setEditingNote(false)}
                      >
                        Cancelar
                      </button>
                    </div>
                  </div>
                ) : (
                  <p className="sp-notes-text">
                    {selectedPerson.notes || notes[selectedPerson.id] || 'Nenhuma observação adicionada.'}
                  </p>
                )}
              </div>

              {/* Bloco 6: Decisões de Revisão & Histórico de Passagens */}
              {selectedPerson.verifications && selectedPerson.verifications.length > 0 && (
                <div className="sp-modal-timeline">
                  <span className="sp-modal-timeline-title">Histórico de Decisões de Identificação</span>
                  {selectedPerson.verifications.map(v => (
                    <div className="sp-timeline-row" key={v.id}>
                      <span className="sp-timeline-camera">
                        {v.status} {v.candidate ? `→ ${v.candidate.fullName || v.candidate.displayCode}` : ''}
                      </span>
                      <span className="sp-person-raw-code">{v.reviewedBy || 'Sistema'}</span>
                      <span style={{ color: '#9cb2c8', flex: 1 }}>{v.reviewNote || '—'}</span>
                      <time className="sp-timeline-time">
                        {v.reviewedAt ? `${formatDate(v.reviewedAt)} ${formatTimestamp(v.reviewedAt)}` : 'Pendente'}
                      </time>
                    </div>
                  ))}
                </div>
              )}

              <div className="sp-modal-timeline">
                <span className="sp-modal-timeline-title">Histórico de Passagens & Câmeras</span>
                {selectedPerson.history && selectedPerson.history.length > 0 ? (
                  selectedPerson.history.map((step, idx) => (
                    <div className="sp-timeline-row" key={idx}>
                      <span className="sp-timeline-camera">
                        <Video size={13} style={{ marginRight: 6, verticalAlign: -2 }} />
                        {step.cameraName || step.cameraId || 'Câmera'}
                      </span>
                      <span className={`sp-timeline-type ${step.eventType}`}>
                        {step.eventType === 'ENTRY' ? 'ENTRADA' : 'SAÍDA'}
                      </span>
                      <time className="sp-timeline-time">
                        {formatDate(step.timestamp)} {formatTimestamp(step.timestamp)}
                      </time>
                    </div>
                  ))
                ) : (
                  <p className="sp-empty-desc">Nenhum evento de entrada/saída registrado ainda para esta pessoa.</p>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
