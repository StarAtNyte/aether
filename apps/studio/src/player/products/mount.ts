/**
 * Product cards of the standalone player: a click on a product (an entity with `product`, or any part of one) opens its
 * card with the name, size, price, details and an Enquire or Buy button; hovering one shows a pointer and its name.
 *
 * Clicks come from explore mode's pick event (`aether:pick-entity`, sent by `../explore.ts` before the walk view glides;
 * the card cancels it so the camera stays). The guide opens a card with `aether:show-product` (`detail: { id }`); "Ask the
 * guide" sends `aether:ask-guide` (`detail: { id }`).
 *
 * On foot (play mode, no weapon) the product under the pointer, or in the middle of the view while the mouse is captured,
 * shows a prompt with its name and price; a click, a tap or E opens its card. An open card frees a captured mouse, and
 * closing it captures the mouse again.
 *
 * Lazy-loaded by `PlayerApp.tsx` for worlds with products only.
 */
import type { EntityId } from "@aether/core";
import type { Simulation } from "../../engine/Simulation";
import { isTypingTarget } from "../../engine/input";
import {
  aimPoint,
  ASK_GUIDE_EVENT,
  isClick,
  PICK_ENTITY_EVENT,
  productCard,
  productOwner,
  SHOW_PRODUCT_EVENT,
  type ProductCard,
  type ProductWorld,
} from "./model";
import "../products.css";
import { pb, pe } from "@aether/core/perf-probe";

/** Least time (ms) between two hover raycasts. */
const HOVER_MS = 80;
/** Farthest product a hover or a click reaches in explore mode (m). */
const REACH = 80;
/** The same on foot. */
const WALK_REACH = 8;

/** Mount the cards over `host` (the player root); returns the unmount. */
export function mountProducts(
  sim: Simulation,
  world: ProductWorld,
  host: HTMLElement,
): () => void {
  const canvas = sim.renderer.domElement;
  let card: HTMLElement | null = null;
  let openId: EntityId | null = null;
  let returnFocus: HTMLElement | null = null;
  /** The open card took the mouse from the walk: closing it gives it back. */
  let recapture = false;

  const captured = (): boolean => document.pointerLockElement === canvas;
  const walking = (): boolean =>
    sim.mode === "play" && !sim.isPaused && !world.player?.weapon;

  const label = document.createElement("div");
  label.className = "pl-prod-hover";
  label.setAttribute("aria-hidden", "true");
  label.hidden = true;
  host.appendChild(label);

  /** The product under client coordinates (null: none). */
  const productAt = (
    clientX: number,
    clientY: number,
    reach = REACH,
  ): EntityId | null => {
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return null;
    const ndcX = ((clientX - rect.left) / rect.width) * 2 - 1;
    const ndcY = -(((clientY - rect.top) / rect.height) * 2 - 1);
    const r = sim.renderer;
    const ray = r.cursorRay(ndcX, ndcY);
    return productOwner(
      world,
      r.raycastWorld(ray.origin, ray.direction, reach)?.id,
    );
  };

  const close = (): void => {
    if (!card) return;
    card.remove();
    card = null;
    openId = null;
    const back = returnFocus;
    returnFocus = null;
    if (back?.isConnected) back.focus({ preventScroll: true });
    else canvas.focus({ preventScroll: true });
    const again = recapture && walking();
    recapture = false;
    // A browser may refuse; the next press on the view captures the mouse then.
    if (again)
      void Promise.resolve(canvas.requestPointerLock()).catch(() => undefined);
  };

  /** The card needs the mouse. */
  const freeMouse = (): void => {
    if (!captured()) return;
    recapture = true;
    document.exitPointerLock();
  };

  const open = (id: EntityId | null | undefined): boolean => {
    const model = productCard(world, id);
    if (!model) return false;
    if (openId === model.id && card) {
      card.focus({ preventScroll: true });
      return true;
    }
    const active = document.activeElement;
    if (!card)
      returnFocus =
        active instanceof HTMLElement && active !== document.body
          ? active
          : null;
    const t0 = pb();
    card?.remove();
    card = renderCard(model, close);
    openId = model.id;
    host.appendChild(card);
    card.focus({ preventScroll: true });
    hideLabel();
    freeMouse();
    pe("card", t0);
    return true;
  };

  // Explore mode: the click explore.ts picked (cancel it: the camera does not glide to the product).
  const onPick = (e: Event): void => {
    const id = (e as CustomEvent<{ id?: unknown }>).detail?.id;
    if (typeof id === "string" && open(id)) e.preventDefault();
  };
  const onShow = (e: Event): void => {
    const id = (e as CustomEvent<{ id?: unknown }>).detail?.id;
    if (typeof id === "string") open(id);
    // `{ id: null }`: close the card (the guide moving on to a stop without a product).
    else if (id === null) close();
  };

  // On foot. The first press on the view also captures the mouse (engine/input.ts), so a click is told from a turn of the
  // view by how far the pointer moved, not by where it is.
  let mouse: { x: number; y: number } | null = null;
  let press: { id: number; dx: number; dy: number; on: EntityId | null } | null =
    null;
  const walkProduct = (at: { x: number; y: number }): EntityId | null =>
    productAt(at.x, at.y, WALK_REACH);
  const aim = (): { x: number; y: number } =>
    aimPoint(canvas.getBoundingClientRect(), mouse, captured());
  const onDown = (e: PointerEvent): void => {
    press = null;
    if (!walking() || !e.isPrimary || e.button !== 0) return;
    // A press beside the card goes back to the walk; the same press captures the mouse.
    recapture = false;
    close();
    const at = captured() ? aim() : { x: e.clientX, y: e.clientY };
    press = { id: e.pointerId, dx: 0, dy: 0, on: walkProduct(at) };
  };
  const onUp = (e: PointerEvent): void => {
    const p = press;
    press = null;
    if (p?.id === e.pointerId && isClick(p.dx, p.dy, e.pointerType === "touch"))
      open(p.on);
  };
  /** The prompt of what the visitor looks at: the view moves under a still pointer. */
  const look = (): void => {
    if (!walking() || card || (press && !isClick(press.dx, press.dy, false))) {
      if (prompting) hideLabel();
      return;
    }
    const at = aim();
    showLabel(walkProduct(at), at, true);
  };
  const looking = setInterval(look, HOVER_MS);
  // Freeing the mouse for a card is not the visitor leaving the walk (the player pauses then); a capture that was still
  // on its way when the card opened is given up too.
  const onCapture = (e: Event): void => {
    if (!card) return;
    e.stopImmediatePropagation();
    freeMouse();
  };

  // Hover: a pointer and the product's name, at most one raycast per HOVER_MS.
  let lastCast = 0;
  let trailing: ReturnType<typeof setTimeout> | null = null;
  let pending: { x: number; y: number } | null = null;
  let hovered: EntityId | null = null;
  /** The label is the prompt of a visitor on foot. */
  let prompting = false;
  function hideLabel(): void {
    hovered = null;
    prompting = false;
    label.hidden = true;
    canvas.style.cursor = "";
  }
  const cast = (): void => {
    trailing = null;
    const at = pending;
    pending = null;
    if (!at) return;
    lastCast = performance.now();
    showLabel(productAt(at.x, at.y), at, false);
  };
  function showLabel(
    id: EntityId | null,
    at: { x: number; y: number },
    prompt: boolean,
  ): void {
    const m = productCard(world, id);
    if (!m) {
      if (hovered) hideLabel();
      return;
    }
    if (id !== hovered || prompt !== prompting) {
      hovered = id;
      prompting = prompt;
      label.classList.toggle("pl-prod-hover--walk", prompt);
      if (prompt) {
        const about = el("span", "pl-prod-hover__about");
        about.appendChild(el("span", "pl-prod-hover__name", m.name));
        if (m.price)
          about.appendChild(el("span", "pl-prod-hover__price", m.price));
        label.replaceChildren(about, el("kbd", "pl-prod-hover__key", "E"));
      } else label.textContent = m.price ? `${m.name} · ${m.price}` : m.name;
    }
    label.hidden = false;
    const rect = host.getBoundingClientRect();
    const centred = prompt && (captured() || !mouse);
    const w = label.offsetWidth;
    const x = at.x - rect.left + (centred ? -w / 2 : 14);
    const y = at.y - rect.top + (centred ? 26 : 18);
    label.style.transform = `translate(${Math.round(Math.max(8, Math.min(x, rect.width - w - 8)))}px, ${Math.round(Math.min(y, rect.height - label.offsetHeight - 8))}px)`;
    canvas.style.cursor = "pointer";
  }
  const onMove = (e: PointerEvent): void => {
    if (press?.id === e.pointerId) {
      press.dx += e.movementX;
      press.dy += e.movementY;
    }
    mouse =
      e.pointerType === "touch" ? null : { x: e.clientX, y: e.clientY };
    if (sim.mode === "play") return;
    if (e.pointerType === "touch" || e.buttons !== 0) {
      if (hovered) hideLabel();
      pending = null;
      return;
    }
    pending = { x: e.clientX, y: e.clientY };
    if (trailing) return;
    const wait = HOVER_MS - (performance.now() - lastCast);
    if (wait <= 0) cast();
    else trailing = setTimeout(cast, wait);
  };
  const onLeave = (): void => {
    pending = null;
    mouse = null;
    if (hovered) hideLabel();
  };

  // Escape closes the card before the player's own Escape (the menu); keys pressed on the card stay with it.
  const onKey = (e: KeyboardEvent): void => {
    if (!card) {
      if (e.code !== "KeyE" || e.repeat || !walking()) return;
      if (e.ctrlKey || e.metaKey || e.altKey || isTypingTarget(e.target)) return;
      // Acted: the key must not also use what is beside the product.
      if (open(walkProduct(aim()))) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopImmediatePropagation();
      close();
      return;
    }
    if (e.target instanceof Node && card.contains(e.target) && e.key !== "Tab")
      e.stopImmediatePropagation();
  };

  window.addEventListener(PICK_ENTITY_EVENT, onPick);
  window.addEventListener(SHOW_PRODUCT_EVENT, onShow);
  window.addEventListener("keydown", onKey, { capture: true });
  window.addEventListener("pointerlockchange", onCapture, { capture: true });
  canvas.addEventListener("pointerdown", onDown);
  canvas.addEventListener("pointerup", onUp);
  canvas.addEventListener("pointermove", onMove);
  canvas.addEventListener("pointerleave", onLeave);
  return () => {
    window.removeEventListener(PICK_ENTITY_EVENT, onPick);
    window.removeEventListener(SHOW_PRODUCT_EVENT, onShow);
    window.removeEventListener("keydown", onKey, { capture: true });
    window.removeEventListener("pointerlockchange", onCapture, { capture: true });
    clearInterval(looking);
    canvas.removeEventListener("pointerdown", onDown);
    canvas.removeEventListener("pointerup", onUp);
    canvas.removeEventListener("pointermove", onMove);
    canvas.removeEventListener("pointerleave", onLeave);
    if (trailing) clearTimeout(trailing);
    canvas.style.cursor = "";
    card?.remove();
    card = null;
    label.remove();
  };
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  textContent?: string,
): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  n.className = className;
  if (textContent !== undefined) n.textContent = textContent;
  return n;
}

let cardSerial = 0;

/** The card's DOM (text only through textContent: product data comes from the world file). */
function renderCard(m: ProductCard, close: () => void): HTMLElement {
  const titleId = `pl-prod-title-${++cardSerial}`;
  const card = el("section", "pl-prod");
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-labelledby", titleId);
  card.tabIndex = -1;
  card.dataset.testid = "pl-product-card";
  card.dataset.product = m.id;

  const x = el("button", "pl-prod__close");
  x.type = "button";
  x.setAttribute("aria-label", "Close");
  x.innerHTML =
    '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
  x.addEventListener("click", close);
  card.appendChild(x);

  card.appendChild(el("p", "pl-prod__eyebrow", "On show"));
  const h = el("h2", "pl-prod__name", m.name);
  h.id = titleId;
  card.appendChild(h);

  if (m.price || m.size) {
    const meta = el("div", "pl-prod__meta");
    if (m.price) meta.appendChild(el("span", "pl-prod__price", m.price));
    if (m.size) meta.appendChild(el("span", "pl-prod__size", m.size));
    card.appendChild(meta);
  }
  if (m.details) card.appendChild(el("p", "pl-prod__details", m.details));

  const actions = el("div", "pl-prod__actions");
  if (m.action) {
    const a = el("a", "pl-btn pl-btn--primary pl-prod__buy", m.action.label);
    a.href = m.action.url;
    if (!m.action.mail) a.target = "_blank";
    a.rel = "noopener noreferrer";
    actions.appendChild(a);
  }
  if (m.askGuide) {
    const ask = el("button", "pl-btn pl-prod__ask", "Ask the guide");
    ask.type = "button";
    ask.addEventListener("click", () =>
      window.dispatchEvent(
        new CustomEvent(ASK_GUIDE_EVENT, { detail: { id: m.id } }),
      ),
    );
    actions.appendChild(ask);
  }
  if (actions.childElementCount > 0) card.appendChild(actions);
  if (!m.action)
    card.appendChild(
      el("p", "pl-prod__note", "This showroom is not connected to a shop yet."),
    );
  return card;
}
