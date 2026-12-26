import bcrypt from 'bcryptjs';
import { pool, withTransaction } from '../../db/pool';
import { signAuthToken, type UserRole } from '../../middleware/auth';
import { AppError } from '../../middleware/errorHandler';
import type { LoginInput, RegisterInput } from './schemas';

export interface AuthResponse {
  token: string;
  user: {
    id: string;
    email: string;
    name: string;
    role: UserRole;
    rider_id: string | null;
    restaurant_id: string | null;
  };
}

interface PgError {
  code?: string;
}

export async function registerUser(input: RegisterInput): Promise<AuthResponse> {
  const passwordHash = await bcrypt.hash(input.password, 10);

  try {
    const result = await withTransaction(async (client) => {
      const userInsert = await client.query<{
        id: string;
        email: string;
        name: string;
        role: UserRole;
      }>(
        `INSERT INTO users (email, password_hash, role, name)
         VALUES ($1, $2, $3, $4)
         RETURNING id, email, name, role`,
        [input.email, passwordHash, input.role, input.name]
      );

      const user = userInsert.rows[0];
      let riderId: string | null = null;
      let restaurantId: string | null = null;

      if (input.role === 'restaurant') {
        const restName = input.restaurant_name ?? input.name;
        const restLat = input.lat ?? 0;
        const restLng = input.lng ?? 0;

        const restInsert = await client.query<{ id: string }>(
          `INSERT INTO restaurants (owner_user_id, name, lat, lng)
           VALUES ($1, $2, $3, $4)
           RETURNING id`,
          [user.id, restName, restLat, restLng]
        );
        restaurantId = restInsert.rows[0].id;
      } else if (input.role === 'rider') {
        const capacity = input.capacity ?? 2;
        const riderInsert = await client.query<{ id: string }>(
          `INSERT INTO riders (user_id, capacity, status)
           VALUES ($1, $2, 'OFFLINE')
           RETURNING id`,
          [user.id, capacity]
        );
        riderId = riderInsert.rows[0].id;
      }

      return { user, riderId, restaurantId };
    });

    const token = signAuthToken({
      sub: result.user.id,
      role: result.user.role,
      rider_id: result.riderId,
      restaurant_id: result.restaurantId,
    });

    return {
      token,
      user: {
        id: result.user.id,
        email: result.user.email,
        name: result.user.name,
        role: result.user.role,
        rider_id: result.riderId,
        restaurant_id: result.restaurantId,
      },
    };
  } catch (err) {
    const pgErr = err as PgError;
    if (pgErr && pgErr.code === '23505') {
      throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists');
    }
    throw err;
  }
}

export async function loginUser(input: LoginInput): Promise<AuthResponse> {
  const result = await pool.query<{
    id: string;
    email: string;
    name: string;
    role: UserRole;
    password_hash: string;
    rider_id: string | null;
    restaurant_id: string | null;
  }>(
    `SELECT
       u.id,
       u.email,
       u.name,
       u.role,
       u.password_hash,
       r.id AS rider_id,
       (
         SELECT rest.id
         FROM restaurants rest
         WHERE rest.owner_user_id = u.id
         ORDER BY rest.created_at ASC
         LIMIT 1
       ) AS restaurant_id
     FROM users u
     LEFT JOIN riders r ON r.user_id = u.id
     WHERE u.email = $1`,
    [input.email]
  );

  const user = result.rows[0];
  if (!user) {
    throw new AppError(401, 'UNAUTHORIZED', 'Invalid email or password');
  }

  const passwordValid = await bcrypt.compare(input.password, user.password_hash);
  if (!passwordValid) {
    throw new AppError(401, 'UNAUTHORIZED', 'Invalid email or password');
  }

  const token = signAuthToken({
    sub: user.id,
    role: user.role,
    rider_id: user.rider_id,
    restaurant_id: user.restaurant_id,
  });

  return {
    token,
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      rider_id: user.rider_id,
      restaurant_id: user.restaurant_id,
    },
  };
}
