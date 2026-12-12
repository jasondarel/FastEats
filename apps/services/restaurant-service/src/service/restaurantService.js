import axios from "axios";
import pool from "../config/dbInit.js";

export const isRestaurantAvailableByNameId = async (restaurantName, restaurantId) => {
    const result = await pool.query(
        `SELECT 1 FROM restaurants WHERE restaurant_name = $1 AND restaurant_id != $2`,
        [restaurantName, restaurantId]
    );
    return result.rowCount > 0;
};

export const isRestaurantAvailableByName = async (restaurantName) => {
    const result = await pool.query("SELECT 1 FROM restaurants WHERE restaurant_name = $1", [restaurantName]);
    return result.rowCount > 0;
}

export const isRestaurantAvailableById = async (restaurantId) => {
    const result = await pool.query(
        `SELECT 1 FROM restaurants WHERE restaurant_id = $1`,
        [restaurantId]
    );
    return result.rowCount > 0;
};

export const createRestaurantService = async (restaurantReq) => {
    const result = await pool.query(
        `INSERT INTO restaurants (restaurant_name, restaurant_province, restaurant_city, restaurant_district, restaurant_village, restaurant_address, owner_id, restaurant_image) 
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [
            restaurantReq.restaurantName,
            restaurantReq.restaurantProvince,
            restaurantReq.restaurantCity,
            restaurantReq.restaurantDistrict,
            restaurantReq.restaurantVillage,
            restaurantReq.restaurantAddress,
            restaurantReq.ownerId,
            restaurantReq.restaurantImage,
        ]
    );
    return result.rows[0];
};


export const updateRestaurantService = async (restaurantReq, id) => {
    const result = await pool.query(
        `UPDATE restaurants 
        SET 
        restaurant_name = $1, 
        restaurant_address = $2, 
        restaurant_image = $3,
        restaurant_province = $4,
        restaurant_city = $5,
        restaurant_district = $6,
        restaurant_village = $7, 
        updated_at = NOW()
        WHERE restaurant_id = $8 
        RETURNING *`,
        [restaurantReq.restaurantName, restaurantReq.restaurantAddress, restaurantReq.restaurantImage, restaurantReq.restaurantProvince, restaurantReq.restaurantCity, restaurantReq.restaurantDistrict, restaurantReq.restaurantVillage, id]
    );

    if (result.rows.length === 0) {
        return null;
    }
    return result.rows[0];
};

export const deleteRestaurantService = async (id) => {
    const result = await pool.query(
        `DELETE FROM restaurants WHERE restaurant_id = $1 RETURNING *`,
        [id]
    );
    if (result.rows.length === 0) {
        return null;
    }
    return result.rows[0];
};



export const isOwnerAvailable = async(ownerId) => {
    try {
        const response = await axios.get(`${API_URL}/user/is-user-exist/${ownerId}`);
        if(response.data.success) {
            return true;
        }
        return false;
    } catch(err) {
        return false;
    }
}

export const getRestaurantsService = async (ownerId, filters = null) => {
    try {
        const conditions = [];
        const params = [];
        let paramIndex = 1;

        // Omit owner exclusion for internal service queries that have no userId.
        if (ownerId !== undefined && ownerId !== null) {
            conditions.push(`owner_id != $${paramIndex++}`);
            params.push(ownerId);
        }

        if (filters) {
            if (filters.province) {
                conditions.push(`restaurant_province = $${paramIndex++}`);
                params.push(filters.province);
            }
            if (filters.city) {
                conditions.push(`restaurant_city = $${paramIndex++}`);
                params.push(filters.city);
            }
            if (filters.district) {
                conditions.push(`restaurant_district = $${paramIndex++}`);
                params.push(filters.district);
            }
            if (filters.village) {
                conditions.push(`restaurant_village = $${paramIndex++}`);
                params.push(filters.village);
            }
            if (filters.q) {
                conditions.push(`restaurant_name ILIKE $${paramIndex++}`);
                params.push(`%${filters.q}%`);
            }
            if (typeof filters.isOpen === "boolean") {
                conditions.push(`is_open = $${paramIndex++}`);
                params.push(filters.isOpen);
            }
        }

        let query = "SELECT * FROM restaurants";
        if (conditions.length > 0) {
            query += ` WHERE ${conditions.join(" AND ")}`;
        }
        query += " ORDER BY is_open DESC, restaurant_name ASC";

        if (filters?.limit !== undefined && filters?.limit !== null) {
            const parsedLimit = Number.parseInt(filters.limit, 10);
            if (Number.isInteger(parsedLimit) && parsedLimit > 0) {
                const boundedLimit = Math.min(parsedLimit, 50);
                query += ` LIMIT $${paramIndex++}`;
                params.push(boundedLimit);
            }
        }

        const result = await pool.query(query, params);
        return result.rows;
    } catch (error) {
        console.error("❌ Error fetching restaurants:", error);
        throw error;
    }
};


export const getRestaurantByOwnerIdService = async (ownerId) => {
    try {
        const result = await pool.query(
            "SELECT * FROM restaurants WHERE owner_id = $1",
            [ownerId]
        );
        return result.rows[0] || null;
    } catch (error) {
        console.error("❌ Error fetching restaurant by owner_id:", error);
        throw error;
    }
};

export const getRestaurantByRestaurantIdService = async (restaurantId) => {
    try {
        if (!restaurantId || isNaN(restaurantId)) {
            throw new Error(`Invalid restaurantId: ${restaurantId}`);
        }

        const result = await pool.query(
            "SELECT * FROM restaurants WHERE restaurant_id = $1",
            [parseInt(restaurantId, 10)]
        );
        return result.rows[0] || null;
    } catch (error) {
        console.error("❌ Error fetching restaurant by restaurant_id:", error);
        throw error;
    }
};


export const getRestaurantService = async (Id) => {
    try {
        const result = await pool.query(
            "SELECT * FROM restaurants WHERE restaurant_id = $1",
            [Id]
        );
        return result.rows[0] || null;
    } catch (error) {
        throw error;
    }
};

export const updateOpenRestaurantService = async (restaurantId, isIopen) => {
    try {
        const result = await pool.query(
            `UPDATE restaurants SET is_open = $1 WHERE restaurant_id = $2 RETURNING *`,
            [isIopen, restaurantId]
        );
        return result.rows[0];
    } catch (error) {
        console.error("❌ Error updating restaurant:", error);
        throw error;
    }
}

export const createRestaurantRateService = async ({
    orderId,
    rating,
    review,
    restaurantId,
    userId
}) => {
    try {
        const result = await pool.query(
            `INSERT INTO restaurant_rating (order_id, rating, comment, restaurant_id, user_id, created_at, updated_at) 
            VALUES ($1, $2, $3, $4, $5, now(), now()) RETURNING *`,
            [orderId, rating, review, restaurantId, userId]
        );
        return result.rows[0];
    } catch (error) {
        console.error("❌ Error creating restaurant rating:", error);
        throw error;
    }
}

export const getRestaurantRateService = async ({
    restaurantId,
    userId,
    orderId
}) => {
    try {
        const result = await pool.query(
            `SELECT * FROM restaurant_rating 
            WHERE restaurant_id = $1 AND user_id = $2 AND order_id = $3`,
            [restaurantId, userId, orderId]
        );
        return result.rows[0] || null;
    } catch (error) {
        console.error("❌ Error fetching restaurant rating:", error);
        throw error;
    }
}

export const getAllRestaurantRateService = async (restaurantId) => {
    try {
        const result = await pool.query(
            `SELECT * FROM restaurant_rating 
            WHERE restaurant_id = $1`,
            [restaurantId]
        );
        return result.rows;
    } catch (error) {
        console.error("❌ Error fetching all restaurant ratings:", error);
        throw error;
    }
}