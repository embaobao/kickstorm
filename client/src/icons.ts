import {
  Activity,
  Bot,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Cpu,
  Eye,
  Flame,
  Gamepad2,
  Globe,
  HelpCircle,
  Home,
  Keyboard,
  LogOut,
  Mic,
  MicOff,
  Pause,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Send,
  Share2,
  Shield,
  Sliders,
  Sparkles,
  Terminal,
  Trophy,
  User,
  Users,
  Volume2,
  VolumeX,
  Wifi,
  X,
  Zap,
  createElement,
  type IconNode,
} from 'lucide';

const ICON_MAP: Record<string, IconNode> = {
  activity: Activity,
  bot: Bot,
  check: Check,
  'chevron-left': ChevronLeft,
  'chevron-right': ChevronRight,
  copy: Copy,
  cpu: Cpu,
  eye: Eye,
  flame: Flame,
  gamepad: Gamepad2,
  globe: Globe,
  help: HelpCircle,
  home: Home,
  keyboard: Keyboard,
  logout: LogOut,
  mic: Mic,
  'mic-off': MicOff,
  pause: Pause,
  play: Play,
  plus: Plus,
  radio: Radio,
  refresh: RefreshCw,
  send: Send,
  share: Share2,
  shield: Shield,
  sliders: Sliders,
  sparkles: Sparkles,
  terminal: Terminal,
  trophy: Trophy,
  user: User,
  users: Users,
  volume: Volume2,
  'volume-x': VolumeX,
  wifi: Wifi,
  x: X,
  zap: Zap,
};

export function createIconSvg(name: string, size = 16, strokeWidth = 2.1): SVGElement | null {
  const def = ICON_MAP[name];
  if (!def) return null;
  const svg = createElement(def, {
    width: String(size),
    height: String(size),
    'stroke-width': String(strokeWidth),
    'aria-hidden': 'true',
  });
  svg.classList.add('ui-icon');
  return svg;
}

/** 扫描容器内全部 [data-icon] 占位节点并渲染为矢量 Lucide SVG。 */
export function hydrateIcons(root: ParentNode = document): void {
  const nodes = root.querySelectorAll<HTMLElement>('[data-icon]');
  nodes.forEach((el) => {
    const name = el.dataset.icon;
    if (!name) return;
    const size = Number(el.dataset.size || 16);
    const svg = createIconSvg(name, Number.isFinite(size) ? size : 16);
    if (svg) {
      el.replaceChildren(svg);
    }
  });
}
