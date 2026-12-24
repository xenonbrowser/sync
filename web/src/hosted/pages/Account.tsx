import { useMemo, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import {
  Anchor,
  Apple,
  Bike,
  Bird,
  BookOpen,
  Bot,
  Bug,
  Cake,
  Camera,
  Car,
  Cat,
  Check,
  Cherry,
  Clover,
  Coffee,
  Copy,
  Crown,
  Dog,
  Feather,
  Fingerprint,
  Fish,
  Flame,
  Flower2,
  Gamepad2,
  Ghost,
  Guitar,
  Headphones,
  Heart,
  IceCreamCone,
  Leaf,
  Moon,
  Mountain,
  Music,
  Palette,
  Panda,
  Pencil,
  Pizza,
  Plane,
  Rabbit,
  Rainbow,
  Rocket,
  Sailboat,
  Snail,
  Snowflake,
  Sprout,
  Squirrel,
  Star,
  Sun,
  Trash2,
  TreePine,
  Turtle,
  Umbrella,
  Upload,
  UserRound,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";
import { copyText } from "@/components/ContextMenu";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { IconActionButton } from "@/components/ui/button";
import { Input, SearchInput } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { VirtualList } from "@/components/ui/virtual-list";
import { errorText } from "@/i18n/errors";
import { AccountPicture } from "../AccountProfile";
import type { ALL_ICONS } from "../icons";
import { iconOf, pictureFromFile, pictureFromIcon } from "../picture";
import { useHostedSession } from "../session";
import { EraseRow, InventoryView, Row, Rows, Section } from "../ui";

/** The ones shown first, named in every language. */
const ICONS = {
  cat: Cat,
  dog: Dog,
  rabbit: Rabbit,
  squirrel: Squirrel,
  panda: Panda,
  bird: Bird,
  fish: Fish,
  turtle: Turtle,
  snail: Snail,
  bug: Bug,
  feather: Feather,
  leaf: Leaf,
  clover: Clover,
  sprout: Sprout,
  flower: Flower2,
  tree: TreePine,
  mountain: Mountain,
  sun: Sun,
  moon: Moon,
  star: Star,
  snowflake: Snowflake,
  flame: Flame,
  lightning: Zap,
  rainbow: Rainbow,
  umbrella: Umbrella,
  heart: Heart,
  crown: Crown,
  ghost: Ghost,
  robot: Bot,
  rocket: Rocket,
  apple: Apple,
  cherry: Cherry,
  pizza: Pizza,
  cake: Cake,
  iceCream: IceCreamCone,
  coffee: Coffee,
  music: Music,
  guitar: Guitar,
  headphones: Headphones,
  camera: Camera,
  palette: Palette,
  book: BookOpen,
  game: Gamepad2,
  bike: Bike,
  car: Car,
  plane: Plane,
  sailboat: Sailboat,
  anchor: Anchor,
} satisfies Record<string, LucideIcon>;
const FIRST = new Set<LucideIcon>(Object.values(ICONS));

/** Hue and strength. One lightness for all, so an icon reads equally well on each. */
const COLORS = {
  violet: [290, 1],
  blue: [255, 1],
  teal: [200, 0.6],
  green: [150, 0.8],
  orange: [50, 0.85],
  red: [25, 1],
  pink: [350, 1],
  gray: [255, 0.1],
} as const;
type Color = keyof typeof COLORS;

function gradient(color: Color) {
  const [hue, strength] = COLORS[color];
  return [`oklch(0.6 ${0.19 * strength} ${hue})`, `oklch(0.32 ${0.12 * strength} ${hue})`] as const;
}
const background = (color: Color) => ({ backgroundImage: `linear-gradient(135deg, ${gradient(color).join(", ")})` });

const NAME_LENGTH = 40;

/** The picture as large as it gets, which opens its editor, and the name beside it. */
function Identity() {
  const { t } = useTranslation();
  const { account, setProfile } = useHostedSession();
  const [draft, setDraft] = useState<string | null>(null);
  const saved = account.profile.name ?? "";
  const changed = draft !== null && draft.trim() !== saved;

  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!changed) return setDraft(null);
    void setProfile({ name: draft.trim() || null })
      .then(() => setDraft(null))
      .catch((err: unknown) => toast.error(errorText(err)));
  };

  return (
    <div className="mb-8 flex items-center gap-5">
      <PictureEditor />
      <form data-xn-field="" className="min-w-0 flex-1 sm:max-w-sm" onSubmit={save}>
        <Label htmlFor="account-name">{t("hosted.account.name")}</Label>
        <div className="relative flex items-center">
          <Input
            id="account-name"
            className="pe-12"
            maxLength={NAME_LENGTH}
            value={draft ?? saved}
            onChange={(e) => setDraft(e.target.value)}
          />
          {changed && (
            <IconActionButton
              type="submit"
              label={t("hosted.account.saveName")}
              tone="ghost"
              tooltipAlign="end"
              className="absolute end-1"
            >
              <Check aria-hidden="true" />
            </IconActionButton>
          )}
        </div>
      </form>
    </div>
  );
}

/** What the account shows in every browser. Pressing it offers an icon in a color, or a photo. */
function PictureEditor() {
  const { t } = useTranslation();
  const { account, setProfile } = useHostedSession();
  const [color, setColor] = useState<Color>("violet");
  const file = useRef<HTMLInputElement>(null);
  /** The icon the picture was made of, which a new color then repaints. */
  const chosen = useRef<SVGElement | null>(null);
  const uploadLabel = t("hosted.picture.upload");

  const [search, setSearch] = useState("");
  const [all, setAll] = useState<typeof ALL_ICONS>([]);
  const loadAll = () =>
    void import("../icons")
      .then((loaded) => setAll(loaded.ALL_ICONS))
      .catch((err: unknown) => toast.error(errorText(err)));
  const columns = window.innerWidth < 352 ? 5 : 6;
  const rows = useMemo(() => {
    const first = (Object.keys(ICONS) as Array<keyof typeof ICONS>).map((name) => ({
      label: t(`hosted.picture.icon.${name}`),
      Icon: ICONS[name],
    }));
    const rest = all.filter(({ Icon }) => !FIRST.has(Icon));
    const wanted = search.toLowerCase().split(/\s+/);
    const found = [...first, ...rest].filter(({ label }) => wanted.every((word) => label.toLowerCase().includes(word)));
    return Array.from({ length: Math.ceil(found.length / columns) }, (_, row) =>
      found.slice(row * columns, (row + 1) * columns),
    );
  }, [all, columns, search, t]);

  const latest = useRef(0);
  /** Saves what the last choice draws, however quickly the choices follow each other. */
  const save = (make: () => Promise<ArrayBuffer | null>) => {
    const choice = ++latest.current;
    void make()
      .then((image) => (choice === latest.current ? setProfile({ image }) : undefined))
      .catch((err: unknown) => toast.error(errorText(err)));
  };

  // Beside the picture where the screen is too low for the panel under it.
  const side = window.matchMedia("(max-height: 34rem)").matches ? "right" : "bottom";

  return (
    <Popover
      onOpenChange={(open) => {
        setSearch("");
        if (!open) return;
        loadAll();
        const made = iconOf(account.profile.image);
        chosen.current = made?.icon ?? null;
        if (made && made.color in COLORS) setColor(made.color as Color);
      }}
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger
            aria-label={t("hosted.picture.change")}
            className="group relative shrink-0 cursor-pointer rounded-xn-xl outline-none focus-visible:ring-2 focus-visible:ring-xn-accent focus-visible:ring-offset-2 focus-visible:ring-offset-xn-canvas"
          >
            <Avatar className="size-24 rounded-xn-xl sm:size-28">
              <AccountPicture />
              <AvatarFallback>
                <UserRound aria-hidden="true" className="size-10" />
              </AvatarFallback>
            </Avatar>
            <span className="absolute -end-2 -bottom-2 flex size-8 items-center justify-center rounded-full border border-xn-border bg-popover text-xn-accent shadow-[var(--xn-shadow-lg)] transition-transform duration-150 group-hover:scale-110 motion-reduce:transition-none">
              <Pencil aria-hidden="true" className="size-4" />
            </span>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>{t("hosted.picture.change")}</TooltipContent>
      </Tooltip>
      <PopoverContent
        side={side}
        align="start"
        sideOffset={14}
        collisionPadding={16}
        aria-label={t("hosted.picture.title")}
        onOpenAutoFocus={(event) => {
          // The panel, not its first button, whose tooltip would open too.
          event.preventDefault();
          (event.currentTarget as HTMLElement).focus();
        }}
        className="max-h-(--radix-popover-content-available-height) w-80 max-w-[calc(100vw-2rem)] overflow-y-auto"
      >
        <div className="flex items-center gap-1">
          <SearchInput
            className="me-1 flex-1"
            placeholder={t("layout.search")}
            aria-label={t("layout.search")}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onClear={() => setSearch("")}
          />
          {account.profile.image && (
            <IconActionButton
              label={t("hosted.picture.remove")}
              tone="danger"
              tooltipAlign="end"
              onClick={() => {
                chosen.current = null;
                save(async () => null);
              }}
            >
              <Trash2 aria-hidden="true" />
            </IconActionButton>
          )}
          <IconActionButton label={uploadLabel} tooltipAlign="end" onClick={() => file.current?.click()}>
            <Upload aria-hidden="true" />
          </IconActionButton>
          <input
            ref={file}
            type="file"
            accept="image/*"
            hidden
            aria-label={uploadLabel}
            onChange={({ currentTarget }) => {
              const photo = currentTarget.files?.[0];
              // Choosing the same file again counts too.
              currentTarget.value = "";
              if (!photo) return;
              chosen.current = null;
              save(() => pictureFromFile(photo));
            }}
          />
        </div>
        <fieldset aria-label={t("hosted.picture.colors")} className="grid min-w-0 grid-cols-8">
          {(Object.keys(COLORS) as Color[]).map((name) => (
            <label key={name} className="flex h-9 cursor-pointer items-center justify-center pointer-coarse:h-11">
              <input
                type="radio"
                name="picture-color"
                className="peer sr-only"
                aria-label={t(`hosted.picture.color.${name}`)}
                checked={color === name}
                onChange={() => {
                  setColor(name);
                  const icon = chosen.current;
                  if (icon) save(() => pictureFromIcon(icon, gradient(name), name));
                }}
              />
              <span
                style={background(name)}
                className="size-6 rounded-full ring-offset-2 ring-offset-popover peer-checked:ring-2 peer-checked:ring-xn-text peer-focus-visible:ring-2 peer-focus-visible:ring-xn-accent"
              />
            </label>
          ))}
        </fieldset>
        <fieldset aria-label={t("hosted.picture.icons")} className="flex h-60 min-h-24 min-w-0 shrink flex-col">
          {rows.length > 0 ? (
            <VirtualList
              // Back to the top for another search.
              key={search}
              items={rows}
              estimateSize={49}
              initialRenderCount={6}
              getItemKey={(_, index) => index}
              className="min-h-0 flex-1 rounded-none border-0 bg-transparent"
              listClassName="[&>li]:border-0"
              renderItem={(row) => (
                <div className="grid gap-1 pb-1" style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
                  {row.map(({ label, Icon }, place) => (
                    <button
                      key={place}
                      type="button"
                      aria-label={label}
                      title={label}
                      style={background(color)}
                      className="flex aspect-square cursor-pointer items-center justify-center rounded-xn-md text-[var(--xn-brand-ice)] outline-none focus-visible:ring-2 focus-visible:ring-xn-text focus-visible:ring-inset"
                      onClick={({ currentTarget }) => {
                        const icon = currentTarget.querySelector("svg");
                        if (!icon) return;
                        chosen.current = icon;
                        save(() => pictureFromIcon(icon, gradient(color), color));
                      }}
                    >
                      <Icon aria-hidden="true" className="size-1/2" />
                    </button>
                  ))}
                </div>
              )}
            />
          ) : (
            <p className="m-0 text-xn-text-muted">{t("vault.noResults")}</p>
          )}
        </fieldset>
      </PopoverContent>
    </Popover>
  );
}

/** What the account is called and shows, and the ways to end it. */
export default function Account() {
  const { t } = useTranslation();
  return (
    <InventoryView title={t("layout.account")}>
      {({ accountId }) => (
        <>
          <Identity />
          <div className="mb-8">
            <Rows>
              <Row
                icon={Fingerprint}
                title={t("hosted.privacy.accountId")}
                meta={
                  <span dir="ltr" className="block font-mono break-all">
                    {accountId}
                  </span>
                }
                actions={
                  <IconActionButton
                    label={t("hosted.account.copyId")}
                    size="icon-sm"
                    tooltipAlign="end"
                    onClick={() => void copyText(accountId, t("notice.copied"))}
                  >
                    <Copy aria-hidden="true" />
                  </IconActionButton>
                }
              />
            </Rows>
          </div>
          <Section title={t("hosted.erase.heading")} danger>
            <Rows label={t("hosted.erase.heading")}>
              <EraseRow kind="reset" />
              <EraseRow kind="delete" />
            </Rows>
          </Section>
        </>
      )}
    </InventoryView>
  );
}
