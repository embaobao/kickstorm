import * as THREE from 'three';
import { GAME_CONFIG, type TeamId } from '@lan-soccer/shared/config';
import type {
  AgentTelemetry,
  BallState,
  PlayerState,
  WorldSnapshot,
} from '@lan-soccer/shared/protocol';

interface PlayerRig {
  root: THREE.Group;
  bodyGroup: THREE.Group;
  leftLeg: THREE.Mesh;
  rightLeg: THREE.Mesh;
  leftArm: THREE.Mesh;
  rightArm: THREE.Mesh;
  stunHalo: THREE.Group;
  shadow: THREE.Mesh;
  intentArrow: THREE.Group;
  labelSprite: THREE.Sprite;
  labelText: string;
  labelCoreKey: string;
  lastLabelRedrawMs: number;
  stridePhase: number;
  team: TeamId;
  role: PlayerState['role'];
}

interface Particle {
  mesh: THREE.Mesh;
  vx: number;
  vy: number;
  vz: number;
  life: number;
  maxLife: number;
  gravity: number;
}

interface SpectatorItem {
  mesh: THREE.Mesh;
  baseY: number;
  phase: number;
}

/**
 * 明快卡通低多边形 3D 足球场景渲染器：
 * - 阳光草坪条纹 + 完整球场白线 + 彩色球门网 + 观众看台 + 4 座灯柱 + 广告牌
 * - Q 版卡通球员（大头+球衣+短裤+门将手套+头顶名牌+动态摆臂/铲球/眩晕/庆祝动作）
 * - 地面控制光环、超级射门火焰尾迹、草屑/礼花粒子与电影感平滑跟拍相机
 */
export class SoccerScene {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;

  private readonly ballGroup: THREE.Group;
  private readonly ballMesh: THREE.Mesh;
  private readonly ballShadow: THREE.Mesh;
  private readonly ballAura: THREE.Mesh;
  private readonly trailMeshes: THREE.Mesh[] = [];
  private readonly trailHistory: Array<{ x: number; y: number; z: number; superShot: boolean }> = [];

  private readonly controlRing: THREE.Group;
  private readonly ownerRing: THREE.Mesh;

  private readonly playerRigs = new Map<string, PlayerRig>();
  private readonly particles: Particle[] = [];
  private readonly spectators: SpectatorItem[] = [];
  private readonly particleGeo = new THREE.BoxGeometry(0.24, 0.24, 0.24);

  private camTarget = new THREE.Vector3(0, 1.2, 0);
  private camPos = new THREE.Vector3(0, 22, 26);
  private shakeTime = 0;
  private shakeIntensity = 0;
  private cheerTimer = 0;
  private menuOrbitAngle = 0;

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color('#66D1FF');
    this.scene.fog = new THREE.Fog('#89DEFF', 55, 130);

    this.camera = new THREE.PerspectiveCamera(
      44,
      window.innerWidth / window.innerHeight,
      0.5,
      200,
    );
    this.camera.position.copy(this.camPos);

    this.setupLights();
    this.buildStadium();

    // 足球与阴影 + 超级射门火环
    this.ballGroup = new THREE.Group();
    const ballMat = new THREE.MeshStandardMaterial({
      map: createSoccerBallTexture(),
      roughness: 0.35,
      metalness: 0.05,
    });
    this.ballMesh = new THREE.Mesh(
      new THREE.SphereGeometry(GAME_CONFIG.ball.radius, 20, 16),
      ballMat,
    );
    this.ballMesh.castShadow = true;
    this.ballGroup.add(this.ballMesh);

    this.ballAura = new THREE.Mesh(
      new THREE.SphereGeometry(GAME_CONFIG.ball.radius * 1.48, 16, 12),
      new THREE.MeshBasicMaterial({
        color: '#FF7B00',
        transparent: true,
        opacity: 0.45,
      }),
    );
    this.ballAura.visible = false;
    this.ballGroup.add(this.ballAura);
    this.scene.add(this.ballGroup);

    this.ballShadow = new THREE.Mesh(
      new THREE.CircleGeometry(GAME_CONFIG.ball.radius * 1.2, 20),
      new THREE.MeshBasicMaterial({
        color: '#0F2E1A',
        transparent: true,
        opacity: 0.36,
        depthWrite: false,
      }),
    );
    this.ballShadow.rotation.x = -Math.PI / 2;
    this.ballShadow.position.y = 0.03;
    this.scene.add(this.ballShadow);

    // 球尾迹节点池
    for (let i = 0; i < 12; i++) {
      const m = new THREE.Mesh(
        new THREE.SphereGeometry(GAME_CONFIG.ball.radius * (0.85 - i * 0.055), 10, 8),
        new THREE.MeshBasicMaterial({
          color: '#FFFFFF',
          transparent: true,
          opacity: 0,
          depthWrite: false,
        }),
      );
      m.visible = false;
      this.scene.add(m);
      this.trailMeshes.push(m);
    }

    // 玩家主控地面光环 + 方向箭头
    this.controlRing = new THREE.Group();
    const ringMesh = new THREE.Mesh(
      new THREE.RingGeometry(0.92, 1.22, 28),
      new THREE.MeshBasicMaterial({
        color: '#FFD60A',
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.92,
      }),
    );
    ringMesh.rotation.x = -Math.PI / 2;
    this.controlRing.add(ringMesh);

    const arrowMesh = new THREE.Mesh(
      new THREE.ConeGeometry(0.28, 0.55, 3),
      new THREE.MeshBasicMaterial({ color: '#FFD60A' }),
    );
    arrowMesh.rotation.z = -Math.PI / 2;
    arrowMesh.position.set(1.52, 0.08, 0);
    this.controlRing.add(arrowMesh);
    this.controlRing.position.y = 0.05;
    this.controlRing.visible = false;
    this.scene.add(this.controlRing);

    // 持球者青白高亮圈
    this.ownerRing = new THREE.Mesh(
      new THREE.RingGeometry(0.76, 0.9, 24),
      new THREE.MeshBasicMaterial({
        color: '#FFFFFF',
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.85,
      }),
    );
    this.ownerRing.rotation.x = -Math.PI / 2;
    this.ownerRing.position.y = 0.04;
    this.ownerRing.visible = false;
    this.scene.add(this.ownerRing);

    window.addEventListener('resize', this.handleResize);
  }

  dispose(): void {
    window.removeEventListener('resize', this.handleResize);
    this.renderer.dispose();
  }

  triggerShake(intensity: number, duration: number): void {
    this.shakeIntensity = Math.max(this.shakeIntensity, intensity);
    this.shakeTime = Math.max(this.shakeTime, duration);
  }

  triggerGoalCelebration(x: number, z: number, team: TeamId): void {
    this.cheerTimer = 3.2;
    this.triggerShake(0.65, 0.42);
    const palette =
      team === 'red'
        ? ['#FF3B30', '#FFD60A', '#FFFFFF', '#FF9500']
        : ['#007AFF', '#38BDF8', '#FFD60A', '#FFFFFF'];
    this.spawnBurst(x, 1.5, z, 44, palette, 9.5, 1.4);
  }

  triggerKickBurst(x: number, y: number, z: number, superShot: boolean): void {
    const colors = superShot ? ['#FFD60A', '#FF5500', '#FFF7AD'] : ['#FFFFFF', '#D9F99D'];
    this.spawnBurst(x, y, z, superShot ? 24 : 10, colors, superShot ? 7.5 : 4.2, 0.55);
    if (superShot) this.triggerShake(0.42, 0.28);
  }

  triggerTackleDust(x: number, z: number): void {
    this.spawnBurst(x, 0.25, z, 14, ['#A3E635', '#FDE68A', '#FFFFFF'], 4.5, 0.5);
  }

  /** 大厅背景模式：绕阳光球场优雅俯瞰巡航。 */
  renderMenuBackground(dt: number): void {
    this.menuOrbitAngle += dt * 0.18;
    this.ballGroup.position.set(0, GAME_CONFIG.ball.radius + Math.abs(Math.sin(this.menuOrbitAngle * 4)) * 0.4, 0);
    this.ballMesh.rotation.y += dt * 1.4;
    this.ballShadow.position.set(0, 0.03, 0);
    this.controlRing.visible = false;
    this.ownerRing.visible = false;

    const r = 34;
    this.camera.position.set(
      Math.sin(this.menuOrbitAngle) * r,
      20 + Math.sin(this.menuOrbitAngle * 2) * 2.2,
      Math.cos(this.menuOrbitAngle) * r * 0.85,
    );
    this.camera.lookAt(0, 0.8, 0);
    this.stepSpectatorsAndParticles(dt);
    this.renderer.render(this.scene, this.camera);
  }

  /** 渲染一帧实时比赛画面。 */
  renderMatch(
    snapshot: WorldSnapshot,
    controlledPlayerId: string | null,
    dt: number,
    agentTelemetry?: ReadonlyMap<string, AgentTelemetry>,
  ): void {
    // 1. 更新足球与自转
    this.updateBallVisual(snapshot.ball, dt);

    // 2. 同步球员模型
    const activeIds = new Set<string>();
    let controlledPlayer: PlayerState | null = null;
    let ownerPlayer: PlayerState | null = null;

    for (const p of snapshot.players) {
      activeIds.add(p.id);
      if (p.id === controlledPlayerId) controlledPlayer = p;
      if (p.id === snapshot.ball.ownerId) ownerPlayer = p;

      let rig = this.playerRigs.get(p.id);
      if (!rig || rig.team !== p.team || rig.role !== p.role) {
        if (rig) this.removeRig(rig);
        rig = this.createPlayerRig(p);
        this.playerRigs.set(p.id, rig);
      }
      this.updatePlayerRig(rig, p, dt, agentTelemetry?.get(p.id));
    }

    for (const [id, rig] of this.playerRigs.entries()) {
      if (!activeIds.has(id)) {
        this.removeRig(rig);
        this.playerRigs.delete(id);
      }
    }

    // 3. 控制环 & 持球环
    if (controlledPlayer) {
      this.controlRing.visible = true;
      this.controlRing.position.set(controlledPlayer.x, 0.05, controlledPlayer.z);
      this.controlRing.rotation.y = -controlledPlayer.facing;
    } else {
      this.controlRing.visible = false;
    }

    if (ownerPlayer) {
      this.ownerRing.visible = true;
      this.ownerRing.position.set(ownerPlayer.x, 0.04, ownerPlayer.z);
    } else {
      this.ownerRing.visible = false;
    }

    // 4. 智能 3/4 广播视角跟拍相机
    this.updateCamera(snapshot.ball, controlledPlayer, dt);

    // 5. 观众席欢呼与粒子系统
    this.stepSpectatorsAndParticles(dt);

    this.renderer.render(this.scene, this.camera);
  }

  private handleResize = (): void => {
    this.camera.aspect = window.innerWidth / window.innerHeight;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(window.innerWidth, window.innerHeight);
  };

  private setupLights(): void {
    const hemi = new THREE.HemisphereLight('#DDF4FF', '#3EB853', 1.15);
    this.scene.add(hemi);

    const sun = new THREE.DirectionalLight('#FFF6D6', 1.65);
    sun.position.set(22, 38, 24);
    sun.castShadow = true;
    sun.shadow.mapSize.width = 2048;
    sun.shadow.mapSize.height = 2048;
    sun.shadow.camera.near = 5;
    sun.shadow.camera.far = 110;
    const d = 34;
    sun.shadow.camera.left = -d;
    sun.shadow.camera.right = d;
    sun.shadow.camera.top = d;
    sun.shadow.camera.bottom = -d;
    sun.shadow.bias = -0.0005;
    this.scene.add(sun);

    const fill = new THREE.DirectionalLight('#93C5FD', 0.45);
    fill.position.set(-24, 18, -20);
    this.scene.add(fill);
  }

  private buildStadium(): void {
    const { length, width, goalWidth, goalHeight, goalDepth } = GAME_CONFIG.field;
    const halfL = length * 0.5;
    const halfW = width * 0.5;

    // 外围明亮草地广场
    const apron = new THREE.Mesh(
      new THREE.PlaneGeometry(length + 52, width + 48),
      new THREE.MeshStandardMaterial({ color: '#2FA84F', roughness: 0.92 }),
    );
    apron.rotation.x = -Math.PI / 2;
    apron.position.y = -0.04;
    apron.receiveShadow = true;
    this.scene.add(apron);

    // 主球场草皮（含条纹与完整白线）
    const pitchTex = createPitchTexture();
    const pitch = new THREE.Mesh(
      new THREE.PlaneGeometry(length + 2.4, width + 2.4),
      new THREE.MeshStandardMaterial({ map: pitchTex, roughness: 0.82 }),
    );
    pitch.rotation.x = -Math.PI / 2;
    pitch.receiveShadow = true;
    this.scene.add(pitch);

    // 彩色球场围挡广告板
    const adTex = createAdBoardTexture();
    const adMat = new THREE.MeshStandardMaterial({ map: adTex, roughness: 0.55 });
    const northBoard = new THREE.Mesh(new THREE.BoxGeometry(length + 4, 1.05, 0.35), adMat);
    northBoard.position.set(0, 0.52, -halfW - 2.3);
    northBoard.castShadow = true;
    northBoard.receiveShadow = true;
    this.scene.add(northBoard);

    const southBoard = northBoard.clone();
    southBoard.position.z = halfW + 2.3;
    this.scene.add(southBoard);

    // 两侧底线分段广告板（避开球门）
    const sideSegmentW = (width - goalWidth) * 0.5;
    for (const side of [-1, 1]) {
      for (const zSign of [-1, 1]) {
        const seg = new THREE.Mesh(new THREE.BoxGeometry(0.35, 1.05, sideSegmentW + 1), adMat);
        seg.position.set(
          side * (halfL + 2.2),
          0.52,
          zSign * (goalWidth * 0.5 + sideSegmentW * 0.5 + 0.6),
        );
        seg.castShadow = true;
        this.scene.add(seg);
      }
    }

    // 红蓝双方球门
    this.buildGoal(-halfL, -1, '#FF3B30', goalWidth, goalHeight, goalDepth);
    this.buildGoal(halfL, 1, '#007AFF', goalWidth, goalHeight, goalDepth);

    // 4 个角旗杆
    const flagMat = new THREE.MeshStandardMaterial({ color: '#FFD60A', side: THREE.DoubleSide });
    const poleMat = new THREE.MeshStandardMaterial({ color: '#FFFFFF' });
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 1.6, 8), poleMat);
        pole.position.set(sx * halfL, 0.8, sz * halfW);
        this.scene.add(pole);

        const flag = new THREE.Mesh(new THREE.PlaneGeometry(0.55, 0.36), flagMat);
        flag.position.set(sx * halfL + sx * 0.28, 1.38, sz * halfW);
        this.scene.add(flag);
      }
    }

    // 北侧主看台 + 跳动卡通观众 + 四角灯塔
    this.buildGrandstand(-halfW - 5.2, length + 8, 1);
    this.buildGrandstand(halfW + 7.2, length + 6, -1);
    this.buildFloodlights(halfL + 4.5, halfW + 5.5);
    this.buildFloatingClouds();
  }

  private buildGoal(
    xLine: number,
    outDir: number,
    accentHex: string,
    goalW: number,
    goalH: number,
    goalD: number,
  ): void {
    const group = new THREE.Group();
    const postMat = new THREE.MeshStandardMaterial({
      color: '#FFFFFF',
      roughness: 0.28,
      metalness: 0.15,
    });
    const accentMat = new THREE.MeshStandardMaterial({ color: accentHex, roughness: 0.4 });
    const netMat = new THREE.MeshBasicMaterial({
      color: '#FFFFFF',
      transparent: true,
      opacity: 0.32,
      wireframe: true,
    });

    const postGeo = new THREE.CylinderGeometry(0.14, 0.14, goalH, 12);
    for (const zSign of [-1, 1]) {
      const post = new THREE.Mesh(postGeo, postMat);
      post.position.set(xLine, goalH * 0.5, zSign * goalW * 0.5);
      post.castShadow = true;
      group.add(post);

      // 后支架
      const backPost = new THREE.Mesh(
        new THREE.CylinderGeometry(0.1, 0.1, goalH, 10),
        accentMat,
      );
      backPost.position.set(xLine + outDir * goalD, goalH * 0.5, zSign * goalW * 0.5);
      group.add(backPost);
    }

    const crossbar = new THREE.Mesh(
      new THREE.CylinderGeometry(0.14, 0.14, goalW + 0.28, 12),
      postMat,
    );
    crossbar.rotation.x = Math.PI / 2;
    crossbar.position.set(xLine, goalH, 0);
    crossbar.castShadow = true;
    group.add(crossbar);

    // 彩色门顶装饰条
    const topBar = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.22, goalW + 0.3), accentMat);
    topBar.position.set(xLine + outDir * goalD, goalH, 0);
    group.add(topBar);

    // 球门网（后/顶/两侧）
    const backNet = new THREE.Mesh(new THREE.PlaneGeometry(goalW, goalH, 14, 6), netMat);
    backNet.rotation.y = Math.PI / 2;
    backNet.position.set(xLine + outDir * goalD, goalH * 0.5, 0);
    group.add(backNet);

    const topNet = new THREE.Mesh(new THREE.PlaneGeometry(goalD, goalW, 5, 14), netMat);
    topNet.rotation.x = Math.PI / 2;
    topNet.position.set(xLine + outDir * goalD * 0.5, goalH, 0);
    group.add(topNet);

    for (const zSign of [-1, 1]) {
      const sideNet = new THREE.Mesh(new THREE.PlaneGeometry(goalD, goalH, 5, 6), netMat);
      sideNet.position.set(xLine + outDir * goalD * 0.5, goalH * 0.5, zSign * goalW * 0.5);
      group.add(sideNet);
    }

    this.scene.add(group);
  }

  private buildGrandstand(zBase: number, span: number, faceDir: number): void {
    const tierColors = ['#E2E8F0', '#CBD5E1', '#F8FAFC'];
    const crowdColors = ['#FF3B30', '#007AFF', '#FFD60A', '#22C55E', '#EC4899', '#F97316'];
    const specGeo = new THREE.BoxGeometry(0.55, 0.72, 0.55);

    for (let tier = 0; tier < 3; tier++) {
      const step = new THREE.Mesh(
        new THREE.BoxGeometry(span, 1.3, 2.2),
        new THREE.MeshStandardMaterial({ color: tierColors[tier], roughness: 0.75 }),
      );
      const y = 0.65 + tier * 1.25;
      const z = zBase - faceDir * tier * 2.1;
      step.position.set(0, y, z);
      step.receiveShadow = true;
      this.scene.add(step);

      // 仅在北侧（镜头正对侧）放更多观众，南侧放少量装饰以防遮挡相机
      if (faceDir > 0) {
        const count = 26;
        for (let i = 0; i < count; i++) {
          const x = -span * 0.46 + (i / (count - 1)) * span * 0.92;
          const color = crowdColors[(i * 7 + tier * 3) % crowdColors.length];
          const spec = new THREE.Mesh(
            specGeo,
            new THREE.MeshStandardMaterial({ color, roughness: 0.6 }),
          );
          const baseY = y + 1.02;
          spec.position.set(x, baseY, z);
          this.scene.add(spec);
          this.spectators.push({
            mesh: spec,
            baseY,
            phase: i * 0.55 + tier * 1.3,
          });
        }
      }
    }
  }

  private buildFloodlights(xPos: number, zPos: number): void {
    const poleMat = new THREE.MeshStandardMaterial({ color: '#E2E8F0', roughness: 0.4 });
    const headMat = new THREE.MeshStandardMaterial({
      color: '#1E293B',
      emissive: '#FFFBEB',
      emissiveIntensity: 0.35,
    });
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const tower = new THREE.Group();
        const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.34, 15, 10), poleMat);
        pole.position.y = 7.5;
        tower.add(pole);

        const panel = new THREE.Mesh(new THREE.BoxGeometry(2.6, 1.2, 0.5), headMat);
        panel.position.set(0, 15.2, 0);
        panel.lookAt(-sx * 8, 0, -sz * 6);
        tower.add(panel);

        tower.position.set(sx * xPos, 0, sz * zPos);
        this.scene.add(tower);
      }
    }
  }

  private buildFloatingClouds(): void {
    const cloudMat = new THREE.MeshStandardMaterial({ color: '#FFFFFF', roughness: 0.9 });
    const coords = [
      [-26, 22, -32],
      [18, 25, -36],
      [-6, 28, -42],
      [34, 21, -24],
    ];
    for (const [x, y, z] of coords) {
      const g = new THREE.Group();
      const c1 = new THREE.Mesh(new THREE.SphereGeometry(2.8, 12, 10), cloudMat);
      const c2 = new THREE.Mesh(new THREE.SphereGeometry(2.1, 12, 10), cloudMat);
      c2.position.set(2.3, -0.4, 0.3);
      const c3 = new THREE.Mesh(new THREE.SphereGeometry(1.9, 12, 10), cloudMat);
      c3.position.set(-2.2, -0.5, -0.2);
      g.add(c1, c2, c3);
      g.position.set(x, y, z);
      this.scene.add(g);
    }
  }

  private createPlayerRig(p: PlayerState): PlayerRig {
    const root = new THREE.Group();
    const bodyGroup = new THREE.Group();
    root.add(bodyGroup);

    const isGk = p.role === 'goalkeeper';
    const jerseyHex = isGk
      ? p.team === 'red'
        ? '#F59E0B'
        : '#10B981'
      : p.team === 'red'
        ? '#FF3B30'
        : '#007AFF';
    const trimHex = p.team === 'red' ? '#FFE4E6' : '#DBEAFE';

    const jerseyMat = new THREE.MeshStandardMaterial({ color: jerseyHex, roughness: 0.45 });
    const shortsMat = new THREE.MeshStandardMaterial({ color: '#FFFFFF', roughness: 0.55 });
    const skinMat = new THREE.MeshStandardMaterial({ color: '#FFD2A6', roughness: 0.55 });
    const shoeMat = new THREE.MeshStandardMaterial({ color: '#1E293B', roughness: 0.45 });
    const capMat = new THREE.MeshStandardMaterial({
      color: isGk ? '#1E293B' : jerseyHex,
      roughness: 0.4,
    });

    // 躯干球衣
    const torso = new THREE.Mesh(new THREE.CylinderGeometry(0.42, 0.48, 0.78, 12), jerseyMat);
    torso.position.y = 0.98;
    torso.castShadow = true;
    bodyGroup.add(torso);

    // 胸前条纹
    const stripe = new THREE.Mesh(new THREE.CylinderGeometry(0.44, 0.45, 0.16, 12), new THREE.MeshStandardMaterial({ color: trimHex }));
    stripe.position.y = 1.04;
    bodyGroup.add(stripe);

    // 短裤
    const shorts = new THREE.Mesh(new THREE.CylinderGeometry(0.46, 0.42, 0.34, 12), shortsMat);
    shorts.position.y = 0.52;
    shorts.castShadow = true;
    bodyGroup.add(shorts);

    // Q 版大头 + 眼睛 + 鸭舌帽/发带
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.46, 16, 14), skinMat);
    head.position.y = 1.72;
    head.castShadow = true;
    bodyGroup.add(head);

    const eyeMat = new THREE.MeshBasicMaterial({ color: '#111827' });
    const eyeGeo = new THREE.SphereGeometry(0.065, 8, 8);
    const leftEye = new THREE.Mesh(eyeGeo, eyeMat);
    leftEye.position.set(0.39, 1.76, -0.14);
    const rightEye = new THREE.Mesh(eyeGeo, eyeMat);
    rightEye.position.set(0.39, 1.76, 0.14);
    bodyGroup.add(leftEye, rightEye);

    const capDome = new THREE.Mesh(
      new THREE.SphereGeometry(0.48, 14, 10, 0, Math.PI * 2, 0, Math.PI * 0.52),
      capMat,
    );
    capDome.position.y = 1.78;
    bodyGroup.add(capDome);

    const visor = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.07, 0.52), capMat);
    visor.position.set(0.36, 1.94, 0);
    bodyGroup.add(visor);

    // 双腿
    const legGeo = new THREE.CapsuleGeometry(0.14, 0.32, 6, 8);
    const leftLeg = new THREE.Mesh(legGeo, shoeMat);
    leftLeg.position.set(0, 0.28, -0.2);
    leftLeg.castShadow = true;
    const rightLeg = new THREE.Mesh(legGeo, shoeMat);
    rightLeg.position.set(0, 0.28, 0.2);
    rightLeg.castShadow = true;
    bodyGroup.add(leftLeg, rightLeg);

    // 双臂（门将带醒目白色大手套）
    const armGeo = new THREE.CapsuleGeometry(0.11, 0.34, 6, 8);
    const armMat = isGk ? new THREE.MeshStandardMaterial({ color: '#FFFFFF' }) : jerseyMat;
    const leftArm = new THREE.Mesh(armGeo, armMat);
    leftArm.position.set(0, 1.02, -0.54);
    leftArm.castShadow = true;
    const rightArm = new THREE.Mesh(armGeo, armMat);
    rightArm.position.set(0, 1.02, 0.54);
    rightArm.castShadow = true;
    bodyGroup.add(leftArm, rightArm);

    // 眩晕星星环
    const stunHalo = new THREE.Group();
    const starMat = new THREE.MeshBasicMaterial({ color: '#FFD60A' });
    for (let i = 0; i < 3; i++) {
      const a = (i / 3) * Math.PI * 2;
      const star = new THREE.Mesh(new THREE.OctahedronGeometry(0.12), starMat);
      star.position.set(Math.cos(a) * 0.58, 2.38, Math.sin(a) * 0.58);
      stunHalo.add(star);
    }
    stunHalo.visible = false;
    root.add(stunHalo);

    // 脚底阴影
    const shadow = new THREE.Mesh(
      new THREE.CircleGeometry(0.75, 18),
      new THREE.MeshBasicMaterial({
        color: '#0F2E1A',
        transparent: true,
        opacity: 0.32,
        depthWrite: false,
      }),
    );
    shadow.rotation.x = -Math.PI / 2;
    shadow.position.y = 0.025;
    root.add(shadow);

    // 外部 Agent 实时移动方向意图箭头（贴地高可见度，仅 external_ai 显示）
    const intentArrow = new THREE.Group();
    const arrowColor = p.team === 'red' ? '#FF5E57' : '#38BDF8';
    const arrowMat = new THREE.MeshBasicMaterial({
      color: arrowColor,
      transparent: true,
      opacity: 0.9,
    });
    const shaft = new THREE.Mesh(new THREE.BoxGeometry(1.15, 0.06, 0.2), arrowMat);
    shaft.position.set(1.25, 0.07, 0);
    const tip = new THREE.Mesh(new THREE.ConeGeometry(0.28, 0.52, 4), arrowMat);
    tip.rotation.z = -Math.PI / 2;
    tip.position.set(2.05, 0.07, 0);
    intentArrow.add(shaft, tip);
    intentArrow.visible = false;
    root.add(intentArrow);

    // 头顶名牌精灵
    const labelSprite = createNameplateSprite(p.label, p.team, p.controller, undefined);
    labelSprite.position.set(0, 2.76, 0);
    root.add(labelSprite);

    this.scene.add(root);
    return {
      root,
      bodyGroup,
      leftLeg,
      rightLeg,
      leftArm,
      rightArm,
      stunHalo,
      shadow,
      intentArrow,
      labelSprite,
      labelText: `${p.label}|${p.controller}||`,
      labelCoreKey: `${p.label}|${p.controller}|`,
      lastLabelRedrawMs: 0,
      stridePhase: 0,
      team: p.team,
      role: p.role,
    };
  }

  private removeRig(rig: PlayerRig): void {
    this.scene.remove(rig.root);
    rig.labelSprite.material.map?.dispose();
    rig.labelSprite.material.dispose();
  }

  private updatePlayerRig(
    rig: PlayerRig,
    p: PlayerState,
    dt: number,
    telemetry?: AgentTelemetry,
  ): void {
    rig.root.position.set(p.x, 0, p.z);
    // 服务端坐标 +X 朝右、+Z 朝前下，故 Three.js Y 轴旋转角为 -facing
    rig.bodyGroup.rotation.y = -p.facing;

    if (p.controller === 'external_ai' && telemetry) {
      const mag = Math.hypot(telemetry.moveX, telemetry.moveZ);
      if (mag > 0.12) {
        rig.intentArrow.visible = true;
        rig.intentArrow.rotation.y = -Math.atan2(telemetry.moveZ, telemetry.moveX);
        rig.intentArrow.scale.set(0.75 + Math.min(0.6, mag * 0.55), 1, 1);
      } else {
        rig.intentArrow.visible = false;
      }
    } else {
      rig.intentArrow.visible = false;
    }

    const subLine = formatAgentSubline(p.controller, telemetry);
    const sourceTag = telemetry ? telemetry.source : '';
    const coreKey = `${p.label}|${p.controller}|${sourceTag}`;
    const labelKey = `${coreKey}|${subLine}`;
    if (rig.labelText !== labelKey) {
      const nowMs = performance.now();
      const coreChanged = rig.labelCoreKey !== coreKey;
      // 名字/控制者/来源变更立即重绘；纯动作字幕变更按 350ms 节流，防止高频贴图重建
      if (coreChanged || nowMs - rig.lastLabelRedrawMs >= 350) {
        rig.labelText = labelKey;
        rig.labelCoreKey = coreKey;
        rig.lastLabelRedrawMs = nowMs;
        rig.root.remove(rig.labelSprite);
        rig.labelSprite.material.map?.dispose();
        rig.labelSprite.material.dispose();
        rig.labelSprite = createNameplateSprite(p.label, p.team, p.controller, telemetry, subLine);
        rig.labelSprite.position.set(0, subLine ? 3.06 : 2.76, 0);
        rig.root.add(rig.labelSprite);
      }
    }

    const speed = Math.hypot(p.vx, p.vz);
    if (speed > 0.3) {
      rig.stridePhase += dt * (7 + speed * 1.15);
    }
    const swing = speed > 0.3 ? Math.sin(rig.stridePhase) * 0.72 : 0;
    rig.leftLeg.rotation.z = swing;
    rig.rightLeg.rotation.z = -swing;
    rig.leftArm.rotation.z = -swing * 0.8;
    rig.rightArm.rotation.z = swing * 0.8;

    // 动作姿态变换
    rig.bodyGroup.rotation.z = 0;
    rig.bodyGroup.position.y = 0;
    rig.stunHalo.visible = p.anim === 'stunned' || p.stunTimer > 0;

    if (p.anim === 'tackle') {
      rig.bodyGroup.rotation.z = 0.75;
      rig.bodyGroup.position.y = -0.22;
    } else if (p.anim === 'sprint') {
      rig.bodyGroup.rotation.z = -0.2;
      rig.bodyGroup.position.y = Math.abs(Math.sin(rig.stridePhase)) * 0.14;
    } else if (p.anim === 'celebrate') {
      rig.bodyGroup.position.y = Math.abs(Math.sin(performance.now() * 0.011)) * 0.65;
      rig.leftArm.rotation.x = -2.4;
      rig.rightArm.rotation.x = 2.4;
    } else if (p.anim === 'stunned') {
      rig.stunHalo.rotation.y += dt * 5;
      rig.bodyGroup.rotation.z = Math.sin(performance.now() * 0.02) * 0.16;
    } else {
      rig.leftArm.rotation.x = 0;
      rig.rightArm.rotation.x = 0;
      if (speed > 0.4) {
        rig.bodyGroup.position.y = Math.abs(Math.sin(rig.stridePhase)) * 0.08;
      }
    }
  }

  private updateBallVisual(ball: BallState, dt: number): void {
    this.ballGroup.position.set(ball.x, ball.y, ball.z);
    this.ballMesh.rotation.z -= (ball.vx * dt) / GAME_CONFIG.ball.radius;
    this.ballMesh.rotation.x += (ball.vz * dt) / GAME_CONFIG.ball.radius;
    this.ballMesh.rotation.y += ball.spinY * dt;

    this.ballAura.visible = ball.isSuperShot;
    if (ball.isSuperShot) {
      const s = 1 + Math.sin(performance.now() * 0.035) * 0.14;
      this.ballAura.scale.setScalar(s);
    }

    // 高度越高阴影越淡越小，清晰呈现三维空间感
    this.ballShadow.position.set(ball.x, 0.03, ball.z);
    const heightScale = Math.max(0.45, 1 - (ball.y - GAME_CONFIG.ball.radius) * 0.12);
    this.ballShadow.scale.setScalar(heightScale);

    // 速度尾迹
    const speed = Math.hypot(ball.vx, ball.vy, ball.vz);
    if (speed > 13 || ball.isSuperShot) {
      this.trailHistory.unshift({
        x: ball.x,
        y: ball.y,
        z: ball.z,
        superShot: ball.isSuperShot,
      });
      if (this.trailHistory.length > this.trailMeshes.length) {
        this.trailHistory.pop();
      }
    } else if (this.trailHistory.length > 0) {
      this.trailHistory.pop();
    }

    this.trailMeshes.forEach((mesh, idx) => {
      const point = this.trailHistory[idx];
      if (!point) {
        mesh.visible = false;
        return;
      }
      mesh.visible = true;
      mesh.position.set(point.x, point.y, point.z);
      const mat = mesh.material as THREE.MeshBasicMaterial;
      mat.color.set(point.superShot ? (idx < 4 ? '#FFD60A' : '#FF4500') : '#FFFFFF');
      mat.opacity = Math.max(0.05, 0.55 - idx * 0.045);
    });
  }

  private updateCamera(
    ball: BallState,
    controlled: PlayerState | null,
    dt: number,
  ): void {
    const focusX = controlled ? ball.x * 0.72 + controlled.x * 0.28 : ball.x;
    const focusZ = controlled ? ball.z * 0.72 + controlled.z * 0.28 : ball.z;

    const clampedX = Math.max(-13, Math.min(13, focusX * 0.68));
    const clampedZ = Math.max(-6, Math.min(6, focusZ * 0.55));
    const desiredTarget = new THREE.Vector3(clampedX, 0.6, clampedZ);
    const desiredPos = new THREE.Vector3(
      clampedX * 0.92,
      21.5 + Math.min(3.5, Math.abs(focusX) * 0.08),
      clampedZ + 25.5,
    );

    const alpha = 1 - Math.exp(-5.2 * dt);
    this.camTarget.lerp(desiredTarget, alpha);
    this.camPos.lerp(desiredPos, alpha);

    let sx = 0;
    let sy = 0;
    if (this.shakeTime > 0) {
      this.shakeTime = Math.max(0, this.shakeTime - dt);
      sx = (Math.random() - 0.5) * this.shakeIntensity;
      sy = (Math.random() - 0.5) * this.shakeIntensity;
      if (this.shakeTime === 0) this.shakeIntensity = 0;
    }

    this.camera.position.set(this.camPos.x + sx, this.camPos.y + sy, this.camPos.z);
    this.camera.lookAt(this.camTarget);
  }

  private spawnBurst(
    x: number,
    y: number,
    z: number,
    count: number,
    palette: string[],
    speed: number,
    life: number,
  ): void {
    for (let i = 0; i < count; i++) {
      const mat = new THREE.MeshBasicMaterial({
        color: palette[i % palette.length],
        transparent: true,
        opacity: 1,
      });
      const mesh = new THREE.Mesh(this.particleGeo, mat);
      mesh.position.set(x, y, z);
      this.scene.add(mesh);

      const angle = Math.random() * Math.PI * 2;
      const spd = (0.35 + Math.random() * 0.65) * speed;
      this.particles.push({
        mesh,
        vx: Math.cos(angle) * spd,
        vy: 2.5 + Math.random() * speed * 0.75,
        vz: Math.sin(angle) * spd,
        life,
        maxLife: life,
        gravity: 14,
      });
    }
  }

  private stepSpectatorsAndParticles(dt: number): void {
    const t = performance.now() * 0.004;
    const boost = this.cheerTimer > 0 ? 1 : 0;
    if (this.cheerTimer > 0) this.cheerTimer = Math.max(0, this.cheerTimer - dt);

    for (const s of this.spectators) {
      const amp = boost ? 0.52 : 0.08;
      const freq = boost ? 3.5 : 1.0;
      s.mesh.position.y = s.baseY + Math.abs(Math.sin(t * freq + s.phase)) * amp;
    }

    for (let i = this.particles.length - 1; i >= 0; i--) {
      const pt = this.particles[i];
      pt.life -= dt;
      if (pt.life <= 0) {
        this.scene.remove(pt.mesh);
        (pt.mesh.material as THREE.Material).dispose();
        this.particles.splice(i, 1);
        continue;
      }
      pt.vy -= pt.gravity * dt;
      pt.mesh.position.x += pt.vx * dt;
      pt.mesh.position.y = Math.max(0.05, pt.mesh.position.y + pt.vy * dt);
      pt.mesh.position.z += pt.vz * dt;
      pt.mesh.rotation.x += dt * 6;
      pt.mesh.rotation.y += dt * 4;
      const ratio = pt.life / pt.maxLife;
      (pt.mesh.material as THREE.MeshBasicMaterial).opacity = ratio;
      pt.mesh.scale.setScalar(0.5 + ratio * 0.6);
    }
  }
}

/** 绘制高饱和街机卡通草坪条纹 + 完整标准足球场白线。 */
function createPitchTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 2048;
  canvas.height = 1024;
  const ctx = canvas.getContext('2d')!;

  const stripes = 12;
  const sw = canvas.width / stripes;
  for (let i = 0; i < stripes; i++) {
    ctx.fillStyle = i % 2 === 0 ? '#36C44D' : '#4AD85C';
    ctx.fillRect(i * sw, 0, sw + 1, canvas.height);
  }

  // 轻微边距留白，球场边线在 44x28 内
  const padX = 54;
  const padY = 44;
  const fw = canvas.width - padX * 2;
  const fh = canvas.height - padY * 2;

  ctx.strokeStyle = '#FFFFFF';
  ctx.lineWidth = 10;
  ctx.strokeRect(padX, padY, fw, fh);

  // 中线与中圈
  ctx.beginPath();
  ctx.moveTo(canvas.width / 2, padY);
  ctx.lineTo(canvas.width / 2, canvas.height - padY);
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(canvas.width / 2, canvas.height / 2, 130, 0, Math.PI * 2);
  ctx.stroke();

  ctx.fillStyle = '#FFFFFF';
  ctx.beginPath();
  ctx.arc(canvas.width / 2, canvas.height / 2, 14, 0, Math.PI * 2);
  ctx.fill();

  // 左右禁区与小禁区
  const boxW = fw * 0.165;
  const boxH = fh * 0.56;
  const smallW = fw * 0.068;
  const smallH = fh * 0.28;

  ctx.strokeRect(padX, (canvas.height - boxH) / 2, boxW, boxH);
  ctx.strokeRect(canvas.width - padX - boxW, (canvas.height - boxH) / 2, boxW, boxH);
  ctx.strokeRect(padX, (canvas.height - smallH) / 2, smallW, smallH);
  ctx.strokeRect(canvas.width - padX - smallW, (canvas.height - smallH) / 2, smallW, smallH);

  // 点球点
  ctx.beginPath();
  ctx.arc(padX + boxW * 0.72, canvas.height / 2, 9, 0, Math.PI * 2);
  ctx.arc(canvas.width - padX - boxW * 0.72, canvas.height / 2, 9, 0, Math.PI * 2);
  ctx.fill();

  const tex = new THREE.CanvasTexture(canvas);
  tex.anisotropy = 8;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** 绘制黑白经典足球纹理，让球的旋转与弧线一目了然。 */
function createSoccerBallTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, 512, 256);

  ctx.fillStyle = '#1E293B';
  const patches = [
    [64, 64],
    [192, 64],
    [320, 64],
    [448, 64],
    [128, 176],
    [256, 176],
    [384, 176],
    [0, 176],
    [512, 176],
  ];
  for (const [cx, cy] of patches) {
    ctx.beginPath();
    for (let i = 0; i < 5; i++) {
      const a = (i / 5) * Math.PI * 2 - Math.PI / 2;
      const x = cx + Math.cos(a) * 32;
      const y = cy + Math.sin(a) * 32;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** 绘制彩色活力球场边广告牌贴图。 */
function createAdBoardTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;

  const panels = [
    { bg: '#F43F5E', fg: '#FFFFFF', text: '★ PITCH PULSE 3D ★' },
    { bg: '#FBBF24', fg: '#0F172A', text: 'LAN & AGENT ARENA' },
    { bg: '#007AFF', fg: '#FFFFFF', text: 'AI READY · 60HZ' },
    { bg: '#22C55E', fg: '#FFFFFF', text: 'PLAY TOGETHER!' },
  ];
  const pw = canvas.width / panels.length;
  panels.forEach((p, idx) => {
    ctx.fillStyle = p.bg;
    ctx.fillRect(idx * pw, 0, pw, canvas.height);
    ctx.strokeStyle = '#1B2541';
    ctx.lineWidth = 8;
    ctx.strokeRect(idx * pw + 4, 4, pw - 8, canvas.height - 8);
    ctx.fillStyle = p.fg;
    ctx.font = '900 28px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(p.text, idx * pw + pw / 2, canvas.height / 2);
  });

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** 将 Agent 实时动作与思考压缩为单行头顶字幕。 */
function formatAgentSubline(
  controller: PlayerState['controller'],
  telemetry?: AgentTelemetry,
): string {
  if (controller !== 'external_ai' || !telemetry) return '';
  const actMap: Record<string, string> = {
    shoot: '⚽射门',
    super_shot: '🔥大招',
    pass: '🎯传球',
    tackle: '🦶铲球',
    sprint: '⚡冲刺',
    none: '🏃跑位',
  };
  const act = actMap[telemetry.lastAction] ?? '🏃跑位';
  if (telemetry.lastThought) {
    return `${act}·${telemetry.lastThought.slice(0, 14)}`;
  }
  return `${act} (${telemetry.cmdRateHz}Hz)`;
}

/** 创建球员头顶清晰卡通名牌（外部 Agent 额外附带实时动作/意图字幕）。 */
function createNameplateSprite(
  label: string,
  team: TeamId,
  controller: PlayerState['controller'],
  telemetry?: AgentTelemetry,
  subLine = '',
): THREE.Sprite {
  const canvas = document.createElement('canvas');
  canvas.width = 384;
  canvas.height = subLine ? 120 : 72;
  const ctx = canvas.getContext('2d')!;

  const srcBadge =
    controller === 'external_ai'
      ? telemetry?.source === 'mcp'
        ? '[MCP] '
        : telemetry?.source === 'ws'
          ? '[WS] '
          : '🤖 '
      : '';
  const text = `${srcBadge}${label}`;

  ctx.fillStyle = team === 'red' ? '#FF3B30' : '#007AFF';
  ctx.strokeStyle = '#1B2541';
  ctx.lineWidth = 7;

  ctx.beginPath();
  ctx.roundRect(16, 10, 352, 50, 25);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = '#FFFFFF';
  ctx.font = '900 26px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text.slice(0, 16), 192, 36);

  if (subLine) {
    ctx.fillStyle = 'rgba(27, 37, 65, 0.92)';
    ctx.strokeStyle = '#FFD60A';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.roundRect(24, 68, 336, 42, 16);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#FFD60A';
    ctx.font = '800 21px system-ui, sans-serif';
    ctx.fillText(subLine.slice(0, 18), 192, 90);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(subLine ? 3.2 : 2.7, subLine ? 1.0 : 0.58, 1);
  return sprite;
}
