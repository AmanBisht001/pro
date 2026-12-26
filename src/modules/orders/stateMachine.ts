import type { AuthUser } from '../../middleware/auth';
import { AppError } from '../../middleware/errorHandler';
import type { OrderRow, OrderStatus } from './mapper';

export type TargetOrderStatus = Exclude<OrderStatus, 'PLACED'>;

export interface TransitionPlan {
  noop: boolean;
  writeOutboxReady: boolean;
  cancelPendingOffers: boolean;
  releaseRider: boolean;
}

export function isOwningCustomer(user: AuthUser, order: OrderRow): boolean {
  return user.role === 'customer' && order.customer_id === user.sub;
}

export function isOwningRestaurant(user: AuthUser, order: OrderRow): boolean {
  return (
    user.role === 'restaurant' &&
    user.restaurant_id !== null &&
    user.restaurant_id === order.restaurant_id
  );
}

export function isAssignedRider(user: AuthUser, order: OrderRow): boolean {
  return (
    user.role === 'rider' &&
    user.rider_id !== null &&
    order.assigned_rider_id !== null &&
    user.rider_id === order.assigned_rider_id
  );
}

export function canReadOrder(user: AuthUser, order: OrderRow): boolean {
  return (
    user.role === 'admin' ||
    isOwningCustomer(user, order) ||
    isOwningRestaurant(user, order) ||
    isAssignedRider(user, order)
  );
}

export function evaluateStatusTransition(
  user: AuthUser,
  order: OrderRow,
  target: TargetOrderStatus
): TransitionPlan {
  if (!canReadOrder(user, order)) {
    throw new AppError(403, 'FORBIDDEN', 'You do not have permission to access this order');
  }

  const from = order.status;
  const isAdmin = user.role === 'admin';
  const restaurant = isAdmin || isOwningRestaurant(user, order);
  const customer = isAdmin || isOwningCustomer(user, order);
  const rider = isAdmin || isAssignedRider(user, order);

  if (from === 'PLACED' && target === 'ACCEPTED') {
    if (!restaurant) {
      throw new AppError(403, 'FORBIDDEN', 'Only the owning restaurant or admin can accept an order');
    }
    if (order.payment_status !== 'PAID') {
      throw new AppError(409, 'PAYMENT_REQUIRED', 'Order must be paid before it can be accepted');
    }
    return {
      noop: false,
      writeOutboxReady: false,
      cancelPendingOffers: false,
      releaseRider: false,
    };
  }

  if (from === 'ACCEPTED' && target === 'ACCEPTED') {
    if (!restaurant) {
      throw new AppError(403, 'FORBIDDEN', 'Only the owning restaurant or admin can accept an order');
    }
    if (order.payment_status !== 'PAID') {
      throw new AppError(409, 'PAYMENT_REQUIRED', 'Order must be paid before it can be accepted');
    }
    return {
      noop: true,
      writeOutboxReady: false,
      cancelPendingOffers: false,
      releaseRider: false,
    };
  }

  if (from === 'ACCEPTED' && target === 'READY') {
    if (!restaurant) {
      throw new AppError(403, 'FORBIDDEN', 'Only the owning restaurant or admin can mark an order READY');
    }
    return {
      noop: false,
      writeOutboxReady: true,
      cancelPendingOffers: false,
      releaseRider: false,
    };
  }

  if (from === 'READY' && target === 'PICKED_UP') {
    if (!rider) {
      throw new AppError(403, 'FORBIDDEN', 'Only the assigned rider or admin can pick up an order');
    }
    if (!order.assigned_rider_id) {
      throw new AppError(
        409,
        'ILLEGAL_STATE_TRANSITION',
        'Order cannot be picked up without an assigned rider'
      );
    }
    return {
      noop: false,
      writeOutboxReady: false,
      cancelPendingOffers: false,
      releaseRider: false,
    };
  }

  if (from === 'PICKED_UP' && target === 'DELIVERED') {
    if (!rider) {
      throw new AppError(403, 'FORBIDDEN', 'Only the assigned rider or admin can deliver an order');
    }
    if (!order.assigned_rider_id) {
      throw new AppError(
        409,
        'ILLEGAL_STATE_TRANSITION',
        'Order cannot be delivered without an assigned rider'
      );
    }
    return {
      noop: false,
      writeOutboxReady: false,
      cancelPendingOffers: false,
      releaseRider: true,
    };
  }

  if ((from === 'PLACED' || from === 'ACCEPTED') && target === 'CANCELLED') {
    if (!customer && !restaurant) {
      throw new AppError(
        403,
        'FORBIDDEN',
        'Only the owning customer, restaurant, or admin can cancel this order'
      );
    }
    return {
      noop: false,
      writeOutboxReady: false,
      cancelPendingOffers: true,
      releaseRider: false,
    };
  }

  if (from === 'READY' && target === 'CANCELLED') {
    if (!restaurant) {
      throw new AppError(
        403,
        'FORBIDDEN',
        'Only the owning restaurant or admin can cancel a READY order'
      );
    }
    return {
      noop: false,
      writeOutboxReady: false,
      cancelPendingOffers: true,
      releaseRider: order.assigned_rider_id !== null,
    };
  }

  throw new AppError(
    409,
    'ILLEGAL_STATE_TRANSITION',
    `Cannot transition order from ${from} to ${target}`
  );
}
