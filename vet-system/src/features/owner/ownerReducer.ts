import { getProduct } from './data';
import type { SortKey } from './data';
import type { CartLine, OwnerScreen, ProductCategory, ServiceCategory } from './types';

export type ProductTab = 'description' | 'ingredients' | 'reviews';

export interface OwnerState {
  screen: OwnerScreen;
  history: OwnerRoute[];
  /** Label of the frame (outside this Figma section) shown on the "coming soon" page. */
  soonLabel: string;
  serviceId: string;
  petId: string;
  bookingPetId: string;
  productId: string;
  servicesChip: ServiceCategory | 'all';
  shopChip: ProductCategory | 'all';
  shopQuery: string;
  sort: SortKey;
  sortOpen: boolean;
  cart: CartLine[];
  /** Product Details page controls */
  sizeIndex: number;
  qty: number;
  tab: ProductTab;
  thumb: number;
  toast: string | null;
}

type OwnerRoute = Pick<
  OwnerState,
  | 'screen'
  | 'serviceId'
  | 'petId'
  | 'bookingPetId'
  | 'productId'
  | 'servicesChip'
  | 'shopChip'
  | 'shopQuery'
  | 'sort'
  | 'sortOpen'
  | 'sizeIndex'
  | 'qty'
  | 'tab'
  | 'thumb'
>;

export type OwnerAction =
  | { type: 'BACK' }
  | { type: 'GO_HOME' }
  | { type: 'GO_SERVICES'; chip?: ServiceCategory | 'all' }
  | { type: 'OPEN_SERVICE'; id: string }
  | { type: 'GO_SHOP'; chip?: ProductCategory | 'all'; query?: string }
  | { type: 'OPEN_PRODUCT'; id: string }
  | { type: 'GO_BOOKING'; serviceId?: string; petId?: string }
  | { type: 'GO_APPOINTMENTS'; replaceCurrent?: boolean }
  | { type: 'GO_PET_PROFILE'; id: string }
  | { type: 'GO_RECORDS'; petId?: string }
  | { type: 'GO_MESSAGES' }
  | { type: 'GO_CART' }
  | { type: 'GO_ORDERS'; replaceCurrent?: boolean }
  | { type: 'GO_PROFILE' }
  | { type: 'GO_NOTIFICATIONS' }
  | { type: 'GO_HELP' }
  | { type: 'GO_SOON'; label: string }
  | { type: 'SET_SERVICES_CHIP'; chip: ServiceCategory | 'all' }
  | { type: 'SET_SHOP_CHIP'; chip: ProductCategory | 'all' }
  | { type: 'SET_QUERY'; query: string }
  | { type: 'SET_SORT'; sort: SortKey }
  | { type: 'TOGGLE_SORT' }
  | { type: 'SET_SIZE'; index: number }
  | { type: 'STEP_QTY'; delta: number }
  | { type: 'SET_TAB'; tab: ProductTab }
  | { type: 'SET_THUMB'; index: number }
  | { type: 'ADD_TO_CART'; productId: string; sizeIndex: number; qty: number }
  | { type: 'RESTORE_CART'; cart: CartLine[] }
  | { type: 'SET_CART_QTY'; productId: string; sizeIndex: number; qty: number }
  | { type: 'REMOVE_CART_LINE'; productId: string; sizeIndex: number }
  | { type: 'CLEAR_CART' }
  | { type: 'DISMISS_TOAST' };

export function createInitialState(screen: OwnerScreen = 'owner-home'): OwnerState {
  return {
    screen,
    history: [],
    soonLabel: '',
    serviceId: 'consultation',
    petId: '',
    bookingPetId: '',
    productId: 'dog-food',
    servicesChip: 'all',
    shopChip: 'all',
    shopQuery: '',
    sort: 'Popular',
    sortOpen: false,
    cart: [],
    sizeIndex: 1,
    qty: 1,
    tab: 'description',
    thumb: 0,
    toast: null,
  };
}

function routeFrom(state: OwnerState): OwnerRoute {
  const {
    screen,
    serviceId,
    petId,
    bookingPetId,
    productId,
    servicesChip,
    shopChip,
    shopQuery,
    sort,
    sortOpen,
    sizeIndex,
    qty,
    tab,
    thumb,
  } = state;
  return {
    screen,
    serviceId,
    petId,
    bookingPetId,
    productId,
    servicesChip,
    shopChip,
    shopQuery,
    sort,
    sortOpen,
    sizeIndex,
    qty,
    tab,
    thumb,
  };
}

function navigate(state: OwnerState, screen: OwnerScreen, patch: Partial<OwnerRoute> = {}): OwnerState {
  const route = { ...routeFrom(state), ...patch, screen };
  const sameRoute = state.screen === route.screen
    && (screen !== 'service-details' || state.serviceId === route.serviceId)
    && (screen !== 'product-details' || state.productId === route.productId)
    && (screen !== 'owner-pet-profile' || state.petId === route.petId);
  return {
    ...state,
    ...route,
    history: sameRoute ? state.history : [...state.history, routeFrom(state)],
  };
}

export function ownerReducer(state: OwnerState, action: OwnerAction): OwnerState {
  switch (action.type) {
    case 'BACK': {
      const previous = state.history.at(-1);
      if (previous) return { ...state, ...previous, history: state.history.slice(0, -1), sortOpen: false };
      const fallback: Record<OwnerScreen, OwnerScreen> = {
        'owner-home': 'owner-home',
        'owner-services': 'owner-home',
        'service-details': 'owner-services',
        'appointment-booking': 'owner-services',
        'owner-appointments': 'owner-home',
        'owner-pet-profile': 'owner-home',
        'owner-records': 'owner-home',
        'owner-messages': 'owner-home',
        'owner-cart': 'owner-shop',
        'owner-orders': 'owner-shop',
        'owner-profile': 'owner-home',
        'owner-notifications': 'owner-home',
        'owner-help': 'owner-home',
        'owner-shop': 'owner-home',
        'product-details': 'owner-shop',
        'coming-soon': 'owner-home',
      };
      return { ...state, screen: fallback[state.screen], history: [], sortOpen: false };
    }
    case 'GO_HOME':
      return navigate(state, 'owner-home', { sortOpen: false });
    case 'GO_SERVICES':
      return navigate(state, 'owner-services', { servicesChip: action.chip ?? 'all' });
    case 'OPEN_SERVICE':
      return navigate(state, 'service-details', { serviceId: action.id });
    case 'GO_SHOP':
      return navigate(state, 'owner-shop', {
        shopChip: action.chip ?? 'all',
        shopQuery: action.query ?? '',
        sortOpen: false,
      });
    case 'OPEN_PRODUCT':
      return navigate(state, 'product-details', {
        productId: action.id,
        sizeIndex: getProduct(action.id).defaultSize,
        qty: 1,
        tab: 'description',
        thumb: 0,
      });
    case 'GO_BOOKING':
      return navigate(state, 'appointment-booking', {
        serviceId: action.serviceId ?? state.serviceId,
        bookingPetId: action.petId ?? '',
      });
    case 'GO_APPOINTMENTS':
      return action.replaceCurrent
        ? { ...state, screen: 'owner-appointments' }
        : navigate(state, 'owner-appointments');
    case 'GO_PET_PROFILE':
      return navigate(state, 'owner-pet-profile', { petId: action.id });
    case 'GO_RECORDS':
      return navigate(state, 'owner-records', { petId: action.petId ?? '' });
    case 'GO_MESSAGES':
      return navigate(state, 'owner-messages');
    case 'GO_CART':
      return navigate(state, 'owner-cart');
    case 'GO_ORDERS':
      return action.replaceCurrent
        ? { ...state, screen: 'owner-orders' }
        : navigate(state, 'owner-orders');
    case 'GO_PROFILE':
      return navigate(state, 'owner-profile');
    case 'GO_NOTIFICATIONS':
      return navigate(state, 'owner-notifications');
    case 'GO_HELP':
      return navigate(state, 'owner-help');
    case 'GO_SOON':
      return { ...navigate(state, 'coming-soon'), soonLabel: action.label };
    case 'SET_SERVICES_CHIP':
      return { ...state, servicesChip: action.chip };
    case 'SET_SHOP_CHIP':
      return { ...state, shopChip: action.chip };
    case 'SET_QUERY':
      return { ...state, shopQuery: action.query };
    case 'SET_SORT':
      return { ...state, sort: action.sort, sortOpen: false };
    case 'TOGGLE_SORT':
      return { ...state, sortOpen: !state.sortOpen };
    case 'SET_SIZE':
      return { ...state, sizeIndex: action.index };
    case 'STEP_QTY':
      return { ...state, qty: Math.min(20, Math.max(1, state.qty + action.delta)) };
    case 'SET_TAB':
      return { ...state, tab: action.tab };
    case 'SET_THUMB':
      return { ...state, thumb: action.index };
    case 'ADD_TO_CART': {
      const existing = state.cart.find((l) => l.productId === action.productId && l.sizeIndex === action.sizeIndex);
      const cart = existing
        ? state.cart.map((l) => (l === existing ? { ...l, qty: Math.min(20, l.qty + action.qty) } : l))
        : [...state.cart, { productId: action.productId, sizeIndex: action.sizeIndex, qty: action.qty }];
      return { ...state, cart, toast: `${getProduct(action.productId).name} added to your cart` };
    }
    case 'RESTORE_CART':
      return { ...state, cart: action.cart };
    case 'SET_CART_QTY':
      return {
        ...state,
        cart: state.cart.map((line) => (
          line.productId === action.productId && line.sizeIndex === action.sizeIndex
            ? { ...line, qty: Math.min(20, Math.max(1, action.qty)) }
            : line
        )),
      };
    case 'REMOVE_CART_LINE':
      return {
        ...state,
        cart: state.cart.filter((line) => line.productId !== action.productId || line.sizeIndex !== action.sizeIndex),
      };
    case 'CLEAR_CART':
      return { ...state, cart: [] };
    case 'DISMISS_TOAST':
      return { ...state, toast: null };
    default:
      return state;
  }
}

export const cartCount = (cart: CartLine[]) => cart.reduce((n, l) => n + l.qty, 0);
