"use client";

import * as Phosphor from "@phosphor-icons/react";
import { forwardRef } from "react";
import { AccentedKeyIcon } from "./ui/accented-key-icon";
import { AccentedShareNetworkIcon } from "./ui/accented-share-network-icon";
import { AppleTrashIcon } from "./ui/trash-icon";
import { PeoplePairIcon } from "./ui/people-action-icons";
import type { Icon, IconProps, IconWeight } from "@phosphor-icons/react";

/**
 * Compatibility facade for legacy component names. Every export renders the
 * equivalent official Phosphor icon. Outline geometry is the shared default,
 * without a translucent secondary fill inside the glyph. Key aliases share
 * the neutral outline and blue pinpoint used by password fields.
 * strokeWidth is accepted for source compatibility but intentionally ignored;
 * Phosphor owns the rendered geometry and weight.
 */
export type CanonicalIconProps = Omit<IconProps, "ref"> & {
  strokeWidth?: React.SVGProps<SVGSVGElement>["strokeWidth"];
  absoluteStrokeWidth?: boolean;
};
export type LucideIcon = React.ForwardRefExoticComponent<CanonicalIconProps>;

function createCanonicalIcon(
  icon: Icon,
  defaultWeight: IconWeight = "regular",
): LucideIcon {
  const CanonicalIcon = icon;
  const ForwardedCanonicalIcon = forwardRef<SVGSVGElement, CanonicalIconProps>(
    ({ weight = defaultWeight, strokeWidth: _strokeWidth, absoluteStrokeWidth: _absoluteStrokeWidth, ...props }, ref) => (
      <CanonicalIcon
        ref={ref}
        weight={weight}
        {...props}
        data-canonical-icon="true"
      />
    ),
  );
  ForwardedCanonicalIcon.displayName = "CanonicalIcon";
  return ForwardedCanonicalIcon;
}

export const Bold = createCanonicalIcon(Phosphor.TextB);
export const Image = createCanonicalIcon(Phosphor.Image);
export const Link = createCanonicalIcon(Phosphor.Link);
export const Map = createCanonicalIcon(Phosphor.MapPin);
export const Table = createCanonicalIcon(Phosphor.Table);

export const Activity = createCanonicalIcon(Phosphor.Pulse);
export const AirplaneTilt = createCanonicalIcon(Phosphor.AirplaneTilt, "fill");
export const AlertCircle = createCanonicalIcon(Phosphor.WarningCircle);
export const AlertTriangle = createCanonicalIcon(Phosphor.Warning);
export const AlignCenter = createCanonicalIcon(Phosphor.TextAlignCenter);
export const AlignLeft = createCanonicalIcon(Phosphor.AlignLeft);
export const AlignRight = createCanonicalIcon(Phosphor.AlignRight);
export const Tag = createCanonicalIcon(Phosphor.Tag);
export const Archive = createCanonicalIcon(Phosphor.Archive);
export const ArchiveRestore = createCanonicalIcon(Phosphor.TrayArrowUp);
export const ArrowBendUpLeft = createCanonicalIcon(Phosphor.ArrowBendUpLeft, "regular");
export const ArrowDownLeft = createCanonicalIcon(Phosphor.ArrowDownLeft);
export const ArrowDownRight = createCanonicalIcon(Phosphor.ArrowDownRight);
export const ArrowLeft = createCanonicalIcon(Phosphor.ArrowLeft, "regular");
export const ArrowLeftRight = createCanonicalIcon(Phosphor.ArrowsLeftRight, "regular");
export const ArrowRight = createCanonicalIcon(Phosphor.ArrowRight, "regular");
export const ArrowRightLeft = createCanonicalIcon(Phosphor.ArrowsLeftRight, "regular");
export const ArrowsInLineVertical = createCanonicalIcon(Phosphor.ArrowsInLineVertical, "regular");
export const ArrowsOutLineVertical = createCanonicalIcon(Phosphor.ArrowsOutLineVertical, "regular");
export const ArrowUp = createCanonicalIcon(Phosphor.ArrowUp, "bold");
export const ArrowUpDown = createCanonicalIcon(Phosphor.ArrowsDownUp, "regular");
export const ArrowUpRight = createCanonicalIcon(Phosphor.ArrowUpRight, "regular");
export const AudioLines = createCanonicalIcon(Phosphor.Waveform);
export const BadgeCheck = createCanonicalIcon(Phosphor.SealCheck);
export const Ban = createCanonicalIcon(Phosphor.Prohibit);
export const Banknote = createCanonicalIcon(Phosphor.Money);
export const BarChart3 = createCanonicalIcon(Phosphor.ChartBar);
export const Bed = createCanonicalIcon(Phosphor.Bed);
export const Bell = createCanonicalIcon(Phosphor.Bell);
export const BellOff = createCanonicalIcon(Phosphor.BellSlash);
export const ArrowDown = createCanonicalIcon(Phosphor.ArrowDown);
export const BookOpen = createCanonicalIcon(Phosphor.BookOpen);
export const BookOpenText = createCanonicalIcon(Phosphor.BookOpenText);
export const BookUser = createCanonicalIcon(Phosphor.AddressBook);
export const Bot = createCanonicalIcon(Phosphor.Robot);
export const Brain = createCanonicalIcon(Phosphor.Brain);
export const Briefcase = createCanonicalIcon(Phosphor.Briefcase);
export const BriefcaseBusiness = createCanonicalIcon(Phosphor.Briefcase);
export const Building2 = createCanonicalIcon(Phosphor.Buildings);
export const Cable = createCanonicalIcon(Phosphor.CableCar);
export const Car = createCanonicalIcon(Phosphor.Car, "regular");
export const Calculator = createCanonicalIcon(Phosphor.Calculator);
export const Calendar = createCanonicalIcon(Phosphor.Calendar);
export const CalendarClock = createCanonicalIcon(Phosphor.CalendarDots);
export const CalendarDays = createCanonicalIcon(Phosphor.Calendar);
export const CalendarPlus = createCanonicalIcon(Phosphor.CalendarPlus);
export const ChartColumnIncreasing = createCanonicalIcon(Phosphor.ChartLineUp);
export const ChartNoAxesCombined = createCanonicalIcon(Phosphor.ChartLine);
// A check is a small utility glyph. Duotone paints a second shape behind it,
// which reads as a square inside selected circles and CTA buttons.
export const Check = createCanonicalIcon(Phosphor.Check, "regular");
export const CheckCheck = createCanonicalIcon(Phosphor.Checks, "regular");
export const CheckCircle = createCanonicalIcon(Phosphor.CheckCircle);
export const CheckCircle2 = createCanonicalIcon(Phosphor.CheckCircle);
export const ChevronDown = createCanonicalIcon(Phosphor.CaretDown, "regular");
export const ChevronLeft = createCanonicalIcon(Phosphor.CaretLeft, "regular");
export const ChevronRight = createCanonicalIcon(Phosphor.CaretRight, "regular");
export const ChevronsUpDown = createCanonicalIcon(Phosphor.CaretUpDown, "regular");
export const ChevronUp = createCanonicalIcon(Phosphor.CaretUp, "regular");
export const Church = createCanonicalIcon(Phosphor.Church);
export const CircleAlert = createCanonicalIcon(Phosphor.WarningCircle);
export const CircleAlertIcon = createCanonicalIcon(Phosphor.WarningCircle);
export const CircleCheck = createCanonicalIcon(Phosphor.CheckCircle);
export const CircleCheckIcon = createCanonicalIcon(Phosphor.CheckCircle);
export const CircleDashed = createCanonicalIcon(Phosphor.CircleDashed);
export const CircleIcon = createCanonicalIcon(Phosphor.Circle);
export const ClipboardCheck = createCanonicalIcon(Phosphor.Clipboard);
export const ClipboardCopy = createCanonicalIcon(Phosphor.Copy);
export const ClipboardList = createCanonicalIcon(Phosphor.ClipboardText);
export const Clock = createCanonicalIcon(Phosphor.Clock);
export const Clock3 = createCanonicalIcon(Phosphor.Clock);
export const Cloud = createCanonicalIcon(Phosphor.Cloud);
export const Code2 = createCanonicalIcon(Phosphor.Code);
export const Coffee = createCanonicalIcon(Phosphor.Coffee);
export const Coins = createCanonicalIcon(Phosphor.Coins);
export const Command = createCanonicalIcon(Phosphor.Command);
export const Compass = createCanonicalIcon(Phosphor.Compass);
export const ContactRound = createCanonicalIcon(Phosphor.AddressBook);
export const Copy = createCanonicalIcon(Phosphor.Copy);
export const Cpu = createCanonicalIcon(Phosphor.Cpu);
export const CreditCard = createCanonicalIcon(Phosphor.CreditCard);
export const Crosshair = createCanonicalIcon(Phosphor.Crosshair);
export const Crown = createCanonicalIcon(Phosphor.Crown);
export const Database = createCanonicalIcon(Phosphor.Database);
export const DollarSign = createCanonicalIcon(Phosphor.CurrencyDollar);
export const Download = createCanonicalIcon(Phosphor.Download);
export const ExternalLink = createCanonicalIcon(Phosphor.ArrowSquareOut);
export const Eye = createCanonicalIcon(Phosphor.Eye);
export const EyeOff = createCanonicalIcon(Phosphor.EyeSlash);
export const FileChartColumn = createCanonicalIcon(Phosphor.FileText);
export const FileCheck2 = createCanonicalIcon(Phosphor.FileText);
export const FileDoc = createCanonicalIcon(Phosphor.FileDoc);
export const FilePdf = createCanonicalIcon(Phosphor.FilePdf);
export const FileSlides = createCanonicalIcon(Phosphor.FilePpt);
export const FilePenLine = createCanonicalIcon(Phosphor.NotePencil);
export const FileText = createCanonicalIcon(Phosphor.FileText);
export const FileUp = createCanonicalIcon(Phosphor.FileArrowUp);
export const FirstAid = createCanonicalIcon(Phosphor.FirstAid);
export const ForkKnife = createCanonicalIcon(Phosphor.ForkKnife, "regular");
export const Fingerprint = createCanonicalIcon(Phosphor.Fingerprint);
export const Flame = createCanonicalIcon(Phosphor.Fire);
export const Flag = createCanonicalIcon(Phosphor.Flag);
export const FolderLock = createCanonicalIcon(Phosphor.FolderSimpleLock);
export const FolderSearch = createCanonicalIcon(Phosphor.FolderSimple);
export const GitCompareArrows = createCanonicalIcon(Phosphor.GitBranch);
export const Globe = createCanonicalIcon(Phosphor.Globe);
export const GraduationCap = createCanonicalIcon(Phosphor.GraduationCap);
export const Grid2x2 = createCanonicalIcon(Phosphor.SquaresFour);
export const Hand = createCanonicalIcon(Phosphor.Hand);
export const Hash = createCanonicalIcon(Phosphor.Hash);
export const Heading2 = createCanonicalIcon(Phosphor.TextH);
export const Heart = createCanonicalIcon(Phosphor.Heart);
export const History = createCanonicalIcon(Phosphor.ClockCounterClockwise);
export const Home = createCanonicalIcon(Phosphor.House);
export const ImageIcon = createCanonicalIcon(Phosphor.Image);
export const Inbox = createCanonicalIcon(Phosphor.Tray);
export const Info = createCanonicalIcon(Phosphor.Info);
export const Italic = createCanonicalIcon(Phosphor.TextItalic);
export const Key = AccentedKeyIcon;
export const Keyboard = createCanonicalIcon(Phosphor.Keyboard);
export const KeyRound = AccentedKeyIcon;
export const Landmark = createCanonicalIcon(Phosphor.Bank);
export const Laptop = createCanonicalIcon(Phosphor.Laptop);
export const Layers = createCanonicalIcon(Phosphor.Stack);
export const Layers3 = createCanonicalIcon(Phosphor.Stack);
export const LayoutDashboard = createCanonicalIcon(Phosphor.SquaresFour);
export const LifeBuoy = createCanonicalIcon(Phosphor.Lifebuoy);
export const Lightbulb = createCanonicalIcon(Phosphor.Lightbulb);
export const LineChart = createCanonicalIcon(Phosphor.ChartLine);
export const Link2 = createCanonicalIcon(Phosphor.Link);
export const Linkedin = createCanonicalIcon(Phosphor.LinkedinLogo);
export const LinkIcon = createCanonicalIcon(Phosphor.Link);
export const List = createCanonicalIcon(Phosphor.List);
export const ListOrdered = createCanonicalIcon(Phosphor.ListNumbers);
// Keep shadcn's familiar circular loader silhouette while routing the legacy
// name through the canonical registry.
export const Loader2 = createCanonicalIcon(Phosphor.CircleNotch, "regular");
export const Loader2Icon = createCanonicalIcon(Phosphor.CircleNotch, "regular");
export const LocateFixed = createCanonicalIcon(Phosphor.Crosshair);
export const Lock = createCanonicalIcon(Phosphor.Lock);
export const LockKeyhole = createCanonicalIcon(Phosphor.LockKey);
export const LogIn = createCanonicalIcon(Phosphor.SignIn);
export const LogOut = createCanonicalIcon(Phosphor.SignOut, "regular");
export const Mail = createCanonicalIcon(Phosphor.EnvelopeSimple);
export const MailCheck = createCanonicalIcon(Phosphor.EnvelopeSimple);
export const MailOpen = createCanonicalIcon(Phosphor.EnvelopeSimpleOpen);
export const MailPlus = createCanonicalIcon(Phosphor.EnvelopeSimple);
export const MapIcon = createCanonicalIcon(Phosphor.MapPin);
export const MapPin = createCanonicalIcon(Phosphor.MapPin);
export const MapPinCheck = createCanonicalIcon(Phosphor.MapPin);
export const MapPinned = createCanonicalIcon(Phosphor.MapPin);
export const MapPinOff = createCanonicalIcon(Phosphor.MapPin);
export const Maximize2 = createCanonicalIcon(Phosphor.ArrowsOut);
export const Minimize2 = createCanonicalIcon(Phosphor.ArrowsIn);
export const Medal = createCanonicalIcon(Phosphor.Medal);
export const Menu = createCanonicalIcon(Phosphor.List, "regular");
export const MenuSquare = createCanonicalIcon(Phosphor.List, "regular");
export const MessageCircle = createCanonicalIcon(Phosphor.ChatCircle);
export const MessageSquareText = createCanonicalIcon(Phosphor.ChatText);
export const Mic = createCanonicalIcon(Phosphor.Microphone);
export const MicOff = createCanonicalIcon(Phosphor.MicrophoneSlash);
export const Minus = createCanonicalIcon(Phosphor.Minus);
export const MinusCircle = createCanonicalIcon(Phosphor.MinusCircle);
export const MoreHorizontal = createCanonicalIcon(Phosphor.DotsThree, "regular");
export const MoreVertical = createCanonicalIcon(Phosphor.DotsThreeVertical);
export const Navigation = createCanonicalIcon(Phosphor.NavigationArrow);
export const Newspaper = createCanonicalIcon(Phosphor.Newspaper);
export const NewspaperClipping = createCanonicalIcon(Phosphor.NewspaperClipping);
export const Paperclip = createCanonicalIcon(Phosphor.Paperclip);
export const PanelLeftIcon = createCanonicalIcon(Phosphor.SidebarSimple, "regular");
export const Pause = createCanonicalIcon(Phosphor.Pause);
export const PauseCircle = createCanonicalIcon(Phosphor.PauseCircle);
export const Pencil = createCanonicalIcon(Phosphor.Pencil);
export const PencilLine = createCanonicalIcon(Phosphor.Pencil);
export const PenLine = createCanonicalIcon(Phosphor.Pencil);
export const Percent = createCanonicalIcon(Phosphor.Percent);
export const Phone = createCanonicalIcon(Phosphor.Phone);
export const PhoneCall = createCanonicalIcon(Phosphor.PhoneCall);
export const PieChart = createCanonicalIcon(Phosphor.ChartPie);
export const Pin = createCanonicalIcon(Phosphor.PushPin);
export const PinOff = createCanonicalIcon(Phosphor.PushPinSlash);
export const Play = createCanonicalIcon(Phosphor.Play);
export const PlugZap = createCanonicalIcon(Phosphor.Plug);
export const Plus = createCanonicalIcon(Phosphor.Plus, "regular");
export const Quote = createCanonicalIcon(Phosphor.Quotes);
export const Receipt = createCanonicalIcon(Phosphor.Receipt);
export const RefreshCcw = createCanonicalIcon(Phosphor.ArrowsCounterClockwise, "regular");
export const RefreshCw = createCanonicalIcon(Phosphor.ArrowsClockwise, "regular");
export const RotateCcw = createCanonicalIcon(Phosphor.ArrowCounterClockwise, "regular");
export const Route = createCanonicalIcon(Phosphor.GitBranch);
export const Rows3 = createCanonicalIcon(Phosphor.Rows);
export const Save = createCanonicalIcon(Phosphor.FloppyDisk);
export const Scale = createCanonicalIcon(Phosphor.Scales);
export const ScanSearch = createCanonicalIcon(Phosphor.MagnifyingGlass);
export const ScrollText = createCanonicalIcon(Phosphor.Scroll);
export const Search = createCanonicalIcon(Phosphor.MagnifyingGlass, "regular");
export const SearchCheck = createCanonicalIcon(Phosphor.MagnifyingGlass, "regular");
export const SearchX = createCanonicalIcon(Phosphor.MagnifyingGlass, "regular");
export const Send = createCanonicalIcon(Phosphor.PaperPlaneRight);
export const Smile = createCanonicalIcon(Phosphor.Smiley);
// Stop a running reply. Filled: a duotone square reads as a checkbox, not stop.
export const StopSquare = createCanonicalIcon(Phosphor.Square, "fill");
export const SendHorizontal = createCanonicalIcon(Phosphor.PaperPlaneRight);
export const Settings = createCanonicalIcon(Phosphor.GearSix);
export const Settings2 = createCanonicalIcon(Phosphor.Sliders);
export const Share2 = AccentedShareNetworkIcon;
export const Shield = createCanonicalIcon(Phosphor.Shield);
export const ShieldAlert = createCanonicalIcon(Phosphor.ShieldWarning);
export const ShieldCheck = createCanonicalIcon(Phosphor.ShieldCheck);
export const ShieldOff = createCanonicalIcon(Phosphor.ShieldSlash);
export const ShoppingBag = createCanonicalIcon(Phosphor.ShoppingBag);
export const Siren = createCanonicalIcon(Phosphor.Siren);
export const SlidersHorizontal = createCanonicalIcon(Phosphor.SlidersHorizontal);
export const Smartphone = createCanonicalIcon(Phosphor.DeviceMobile);
export const Sparkle = createCanonicalIcon(Phosphor.Sparkle, "regular");
export const Star = createCanonicalIcon(Phosphor.Star);
export const Store = createCanonicalIcon(Phosphor.Storefront);
export const Target = createCanonicalIcon(Phosphor.Target);
export const Timer = createCanonicalIcon(Phosphor.Timer);
export const ThumbsDown = createCanonicalIcon(Phosphor.ThumbsDown);
export const ThumbsUp = createCanonicalIcon(Phosphor.ThumbsUp);
export const Trash2 = AppleTrashIcon;
export const Train = createCanonicalIcon(Phosphor.Train);
export const Tree = createCanonicalIcon(Phosphor.Tree);
export const TrendingDown = createCanonicalIcon(Phosphor.TrendDown);
export const TrendingUp = createCanonicalIcon(Phosphor.TrendUp);
export const TrendingUpDown = createCanonicalIcon(Phosphor.TrendUp);
export const TriangleAlert = createCanonicalIcon(Phosphor.Warning);
export const TriangleAlertIcon = createCanonicalIcon(Phosphor.Warning);
export const Trophy = createCanonicalIcon(Phosphor.Trophy);
export const Underline = createCanonicalIcon(Phosphor.TextUnderline);
export const Undo2 = createCanonicalIcon(Phosphor.ArrowUUpLeft);
export const Unplug = createCanonicalIcon(Phosphor.Plugs);
export const Upload = createCanonicalIcon(Phosphor.Upload);
export const User = createCanonicalIcon(Phosphor.User);
export const UserPlus = createCanonicalIcon(Phosphor.UserPlus);
export const UserRound = createCanonicalIcon(Phosphor.UserCircle);
export const UserRoundCheck = createCanonicalIcon(Phosphor.UserCircleCheck);
export const UserRoundPlus = createCanonicalIcon(Phosphor.UserCirclePlus);
export const Users = forwardRef<SVGSVGElement, CanonicalIconProps>(
  function Users({ size = 16, ...props }, ref) {
    return <PeoplePairIcon ref={ref} size={size} {...props} />;
  },
);
export const UsersRound = createCanonicalIcon(Phosphor.UsersThree);
export const Volume2 = createCanonicalIcon(Phosphor.SpeakerHigh);
export const VolumeX = createCanonicalIcon(Phosphor.SpeakerSlash);
export const Wallet = createCanonicalIcon(Phosphor.Wallet);
export const WalletCards = createCanonicalIcon(Phosphor.Wallet);
export const Wifi = createCanonicalIcon(Phosphor.WifiHigh);
export const WifiOff = createCanonicalIcon(Phosphor.WifiSlash);
export const Workflow = createCanonicalIcon(Phosphor.FlowArrow);
export const X = createCanonicalIcon(Phosphor.X, "regular");
export const XCircle = createCanonicalIcon(Phosphor.XCircle);
export const Zap = createCanonicalIcon(Phosphor.Lightning);

export const WhatsappLogo = createCanonicalIcon(Phosphor.WhatsappLogo);
export const XLogo = createCanonicalIcon(Phosphor.XLogo);
