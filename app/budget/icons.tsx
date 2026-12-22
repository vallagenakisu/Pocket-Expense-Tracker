"use client";

/**
 * Pocket's icons, from Phosphor (MIT, phosphoricons.com). Each icon is imported
 * on its own so only these end up in the bundle, and they work offline.
 *
 * Buckets store an icon key (like "food") in `categories.icon`. Buckets made
 * before keys existed store a symbol (like "◒"): LEGACY maps those to keys.
 */
import type { ComponentType } from "react";
import type { IconProps, IconWeight } from "@phosphor-icons/react/dist/lib/types";
import { Airplane } from "@phosphor-icons/react/dist/ssr/Airplane";
import { ArrowDownLeft } from "@phosphor-icons/react/dist/ssr/ArrowDownLeft";
import { ArrowRight } from "@phosphor-icons/react/dist/ssr/ArrowRight";
import { ArrowUpRight } from "@phosphor-icons/react/dist/ssr/ArrowUpRight";
import { ArrowsLeftRight } from "@phosphor-icons/react/dist/ssr/ArrowsLeftRight";
import { Baby } from "@phosphor-icons/react/dist/ssr/Baby";
import { Barbell } from "@phosphor-icons/react/dist/ssr/Barbell";
import { Basket } from "@phosphor-icons/react/dist/ssr/Basket";
import { Briefcase } from "@phosphor-icons/react/dist/ssr/Briefcase";
import { CaretRight } from "@phosphor-icons/react/dist/ssr/CaretRight";
import { Car } from "@phosphor-icons/react/dist/ssr/Car";
import { Check } from "@phosphor-icons/react/dist/ssr/Check";
import { ClockCounterClockwise } from "@phosphor-icons/react/dist/ssr/ClockCounterClockwise";
import { Coffee } from "@phosphor-icons/react/dist/ssr/Coffee";
import { Coins } from "@phosphor-icons/react/dist/ssr/Coins";
import { DeviceMobile } from "@phosphor-icons/react/dist/ssr/DeviceMobile";
import { DotsThree } from "@phosphor-icons/react/dist/ssr/DotsThree";
import { Envelope } from "@phosphor-icons/react/dist/ssr/Envelope";
import { FirstAid } from "@phosphor-icons/react/dist/ssr/FirstAid";
import { Flag } from "@phosphor-icons/react/dist/ssr/Flag";
import { ForkKnife } from "@phosphor-icons/react/dist/ssr/ForkKnife";
import { GearSix } from "@phosphor-icons/react/dist/ssr/GearSix";
import { Gift } from "@phosphor-icons/react/dist/ssr/Gift";
import { GraduationCap } from "@phosphor-icons/react/dist/ssr/GraduationCap";
import { Heart } from "@phosphor-icons/react/dist/ssr/Heart";
import { House } from "@phosphor-icons/react/dist/ssr/House";
import { Lightning } from "@phosphor-icons/react/dist/ssr/Lightning";
import { MagnifyingGlass } from "@phosphor-icons/react/dist/ssr/MagnifyingGlass";
import { MusicNotes } from "@phosphor-icons/react/dist/ssr/MusicNotes";
import { PawPrint } from "@phosphor-icons/react/dist/ssr/PawPrint";
import { PiggyBank } from "@phosphor-icons/react/dist/ssr/PiggyBank";
import { Plus } from "@phosphor-icons/react/dist/ssr/Plus";
import { Popcorn } from "@phosphor-icons/react/dist/ssr/Popcorn";
import { Receipt } from "@phosphor-icons/react/dist/ssr/Receipt";
import { ShoppingBag } from "@phosphor-icons/react/dist/ssr/ShoppingBag";
import { Sparkle } from "@phosphor-icons/react/dist/ssr/Sparkle";
import { SquaresFour } from "@phosphor-icons/react/dist/ssr/SquaresFour";
import { TShirt } from "@phosphor-icons/react/dist/ssr/TShirt";
import { Tray } from "@phosphor-icons/react/dist/ssr/Tray";
import { WifiHigh } from "@phosphor-icons/react/dist/ssr/WifiHigh";
import { Wrench } from "@phosphor-icons/react/dist/ssr/Wrench";
import { X } from "@phosphor-icons/react/dist/ssr/X";

const ICONS = {
  // App
  home: House,
  buckets: SquaresFour,
  history: ClockCounterClockwise,
  savings: PiggyBank,
  settings: GearSix,
  plus: Plus,
  transfer: ArrowsLeftRight,
  income: ArrowDownLeft,
  unallocated: Tray,
  entry: Receipt,
  close: X,
  check: Check,
  more: DotsThree,
  search: MagnifyingGlass,
  next: ArrowRight,
  chevron: CaretRight,
  open: ArrowUpRight,
  sms: Envelope,
  // Buckets
  food: ForkKnife,
  groceries: Basket,
  coffee: Coffee,
  transport: Car,
  travel: Airplane,
  house: House,
  bills: Lightning,
  internet: WifiHigh,
  phone: DeviceMobile,
  shopping: ShoppingBag,
  clothes: TShirt,
  health: FirstAid,
  fitness: Barbell,
  fun: Popcorn,
  music: MusicNotes,
  gifts: Gift,
  study: GraduationCap,
  work: Briefcase,
  kids: Baby,
  pets: PawPrint,
  repairs: Wrench,
  love: Heart,
  money: Coins,
  goal: Flag,
  other: Sparkle,
} satisfies Record<string, ComponentType<IconProps>>;

export type IconName = keyof typeof ICONS;

/** The icons offered when making a bucket, in picker order. */
export const BUCKET_ICONS: IconName[] = [
  "food", "groceries", "coffee", "transport", "travel", "house", "bills", "internet",
  "phone", "shopping", "clothes", "health", "fitness", "fun", "music", "gifts",
  "study", "work", "kids", "pets", "repairs", "love", "money", "goal", "other",
];

/** The symbols buckets used before icon keys. */
const LEGACY: Record<string, IconName> = {
  "◒": "food", "↗": "transport", "⌂": "house", "⌁": "bills", "◇": "shopping", "✳": "health",
  "♡": "love", "☕": "coffee", "✦": "other", "♪": "music", "✈": "travel", "⚑": "goal",
};

/** The key for a stored bucket icon, or null if it is something we don't know (shown as text). */
export function iconKey(stored: string | null | undefined): IconName | null {
  if (!stored) return null;
  if (stored in ICONS) return stored as IconName;
  return LEGACY[stored] ?? null;
}

export function Icon({ name, weight = "bold", size = "1em", className }: {
  name: IconName; weight?: IconWeight; size?: number | string; className?: string;
}) {
  const Svg = ICONS[name];
  return <Svg weight={weight} size={size} className={"pk-icon" + (className ? " " + className : "")} aria-hidden="true" focusable="false" />;
}

/** A bucket's stored icon: an icon key, an old symbol, or anything else shown as typed. */
export function BucketGlyph({ icon, weight = "duotone", size }: { icon: string; weight?: IconWeight; size?: number | string }) {
  const key = iconKey(icon);
  if (key) return <Icon name={key} weight={weight} size={size} />;
  return <span className="pk-icon-text" aria-hidden="true">{icon}</span>;
}
