import mongoose from 'mongoose';
import { v4 as uuidv4 } from "uuid";
import { Order } from "../../models/order.model.js";
import { Product } from '../../models/product.model.js';
import { Stock } from '../../models/stock.model.js';
import { ApiError } from "../../utils/ApiError.js";
import { ApiResponse } from "../../utils/ApiResponse.js";
import { asyncHandler } from '../../utils/asyncHandler.js';
import { STOCK_TYPES, ORDER_TYPES } from '../../constants.js';
import { User } from '../../models/user.model.js';
import { Cart } from "../../models/cart.model.js";
import { Address } from "../../models/address.model.js";
import { Coupon } from "../../models/coupon.model.js";
import { Variant } from "../../models/variant.model.js";
import { Inventory } from "../../models/inventory.model.js";
import { CompanyDetails } from "../../models/company_details.model.js";
import { initiatePhonepePayment, checkPhonepeOrderStatus, refundPhonepePayment } from "../../services/phonepe.service.js";
import { initiateRazorpayPayment, refundRazorpayPayment } from "../../services/razorpay.service.js";
import { refundHdfcPayment } from "../../services/hdfc.service.js";
import { Payment } from "../../models/payment.model.js";
import { confirmOrderPaymentLogic, cancelPendingPaymentsForOrder, recalculateOrderRefundTotals } from "../../services/payment.service.js";
import { PartialRequests } from "../../models/partialOrderRequests.model.js";
import { getShiprocketOrderDetails, createShiprocketReturnOrder } from "../../services/shiprocket.service.js";
import { buildOrderInvoiceData, buildProformaInvoiceData } from "../../utils/invoiceCalculator.js";

const syncProductStock = async (productId, session) => {
    const variants = await Variant.find({ productId }).session(session);
    let totalStockSum = 0;
    let availableStockSum = 0;
    for (const v of variants) {
        totalStockSum += v.totalStock || 0;
        availableStockSum += v.availableStock || 0;
    }

    await Product.findByIdAndUpdate(
        productId,
        {
            totalStock: totalStockSum,
            totalProductStock: totalStockSum,
            availableStock: availableStockSum
        },
        { session }
    );

    const inventory = await Inventory.findOne({ product: productId }).session(session);
    if (inventory) {
        inventory.physicalStock = totalStockSum;
        await inventory.save({ session });
    }
};

/* ─────────────────────────────────────────────────────────────────────
   adjustStock (v2) — Cancel / Return pe stock wapas karta hai for variant support
   ───────────────────────────────────────────────────────────────────── */
async function adjustStock(
    order,
    {
        type = STOCK_TYPES.CANCEL,
        session: externalSession = null,
    } = {}
) {
    if (
        !order ||
        order.abondonedOrder ||
        !Array.isArray(order.items) ||
        order.items.length === 0
    ) {
        return null;
    }

    const ownSession = !externalSession;
    const session = externalSession ?? await mongoose.startSession();

    const run = async () => {
        const lockedOrder = await Order.findOneAndUpdate(
            {
                _id: order._id,
                _restockDone: { $ne: true }
            },
            { $set: { _restockDone: true } },
            { new: true, session }
        );

        if (!lockedOrder) {
            console.warn(
                `[adjustStock v2] Skipped — _restockDone already true ` +
                `for order ${order._id} (type: ${type})`
            );
            return null;
        }

        const stockEntries = [];

        for (const item of lockedOrder.items) {
            const qty = Math.floor(Number(item.quantity));
            if (qty <= 0) continue;

            const productId = item.productId?._id
                ? String(item.productId._id)
                : String(item.productId);

            const variantKey = String(item.variantName || "").trim();
            if (!variantKey) {
                throw new ApiError(400, `Missing variantName for product ${productId}`);
            }

            const isScratchy = !!item.isScratchy;

            if (isScratchy) {
                // Scratchy variants are stored inside Product document's scratchyVariants map
                const afterRestore = await Product.findOneAndUpdate(
                    { _id: productId },
                    {
                        $inc: {
                            totalStock: qty,
                            scratchyStock: qty,
                            [`scratchyVariants.${variantKey}`]: qty
                        }
                    },
                    { new: true, session }
                ).select("scratchyVariants totalStock scratchyStock");

                if (!afterRestore) {
                    throw new ApiError(404, `Product "${productId}" not found — restore failed`);
                }

                const updatedStock = afterRestore.scratchyVariants.get(variantKey);
                const previousStock = updatedStock - qty;

                stockEntries.push({
                    orderId: lockedOrder.orderId,
                    type,
                    variantName: variantKey,
                    quantity: qty,
                    previousStock,
                    updatedStock,
                    productId,
                    isScratchy: true
                });
            } else {
                const variantQuery = item.variantId
                    ? { _id: item.variantId }
                    : { productId, name: variantKey };

                const variant = await Variant.findOneAndUpdate(
                    variantQuery,
                    { $inc: { availableStock: qty, totalStock: qty } },
                    { new: true, session }
                );

                if (variant) {
                    const previousAvailable = variant.availableStock - qty;
                    const previousPhysical = variant.totalStock - qty;

                    if (!item.purchaseSets || item.purchaseSets.length === 0) {
                        const fallbackSetId = item.purchaseSetId || (variant.purchaseSets[0] ? String(variant.purchaseSets[0]._id) : "");
                        item.purchaseSets = [{
                            purchaseSetId: fallbackSetId,
                            quantity: qty,
                            price: item.purchasePrice || (variant.purchaseSets[0]?.price || 0)
                        }];
                        item.purchaseSetId = fallbackSetId;
                    }

                    // Distribute restoration across purchaseSets strictly capped at qty
                    let remainingToRestore = qty;
                    for (const alloc of item.purchaseSets) {
                        if (remainingToRestore <= 0) break;
                        const restoreQty = Math.min(remainingToRestore, Math.max(0, Math.floor(Number(alloc.quantity || 0))));
                        if (restoreQty <= 0) continue;

                        if (alloc.purchaseSetId) {
                            const set = variant.purchaseSets.id(alloc.purchaseSetId);
                            if (set) {
                                set.remainingStock += restoreQty;
                                set.availableStock += restoreQty;
                                remainingToRestore -= restoreQty;
                                continue;
                            }
                        }
                        if (variant.purchaseSets.length > 0) {
                            variant.purchaseSets[0].remainingStock += restoreQty;
                            variant.purchaseSets[0].availableStock += restoreQty;
                            remainingToRestore -= restoreQty;
                        }
                    }

                    if (remainingToRestore > 0 && variant.purchaseSets.length > 0) {
                        variant.purchaseSets[0].remainingStock += remainingToRestore;
                        variant.purchaseSets[0].availableStock += remainingToRestore;
                    }

                    await variant.save({ session });

                    // Sync parent product and inventory stock levels
                    await syncProductStock(productId, session);

                    // Fetch parent product to get updated totalProductStock for logging
                    const parentProduct = await Product.findById(productId).session(session);
                    const currentTotalProductStock = parentProduct ? (parentProduct.totalProductStock || parentProduct.totalStock || 0) : 0;

                    stockEntries.push({
                        orderId: lockedOrder.orderId,
                        orderRef: lockedOrder._id,
                        type,
                        category: "physical",
                        variantId: variant._id,
                        variantName: variant.name,
                        purchasePrice: Number(item.purchasePrice || 0),
                        sellingPrice: Math.max(0, Number(item.price || 0) - Number(item.discount || 0)),
                        quantity: qty,
                        previousStock: previousAvailable,
                        updatedStock: variant.availableStock,
                        previousPhysicalStock: previousPhysical,
                        updatedPhysicalStock: variant.totalStock,
                        totalProductStock: currentTotalProductStock,
                        productId,
                        isScratchy: false
                    });
                }
            }
        }

        if (stockEntries.length > 0) {
            await Stock.insertMany(stockEntries, { session });
        }

        return { restored: true };
    };

    try {
        if (ownSession) {
            let result = null;
            await session.withTransaction(async () => {
                result = await run();
            });
            return result;
        } else {
            return await run();
        }
    } catch (err) {
        console.error("[adjustStock v2] failed:", err);
        throw err;
    } finally {
        if (ownSession) session.endSession();
    }
}

/* ─────────────────────────────────────────────────────────────────────
   createPosOrder (v2) — POS order create with scratchy variant support
───────────────────────────────────────────────────────────────────── */
const createPosOrder = asyncHandler(async (req, res) => {
    const session = await mongoose.startSession();

    try {
        const {
            userId,
            name, phoneNo,
            orderAmount,
            gst,
            comments,
            discount = 0,
            discountPercent = 0,
            deliveryCharge = 0,
            subtotal,
            method = 'Cash',
            items
        } = req.body;

        if (
            !userId ||
            !name || !phoneNo ||
            !orderAmount ||
            !method || !items
        ) {
            throw new ApiError(400, 'Required details not found.');
        }

        // Auto-calculate and sync discount/discountPercent
        const subtotalFixed = parseFloat((subtotal || 0).toFixed(2));
        let flatDiscount = Number(discount || 0);
        let percentDiscount = Number(discountPercent || 0);

        if (percentDiscount > 0 && flatDiscount === 0) {
            flatDiscount = parseFloat(((subtotalFixed * percentDiscount) / 100).toFixed(2));
        } else if (flatDiscount > 0 && percentDiscount === 0) {
            percentDiscount = subtotalFixed > 0 ? parseFloat(((flatDiscount / subtotalFixed) * 100).toFixed(2)) : 0;
        } else if (flatDiscount > 0 && percentDiscount > 0) {
            percentDiscount = subtotalFixed > 0 ? parseFloat(((flatDiscount / subtotalFixed) * 100).toFixed(2)) : 0;
        }

        const deliveryChargeFixed = parseFloat(Number(deliveryCharge || 0).toFixed(2));
        const finalOrderAmount = parseFloat((Math.max(0, subtotalFixed - flatDiscount) + deliveryChargeFixed).toFixed(2));

        const nowIso = new Date().toISOString();
        const paymentDate = (method == "Cash" || method == "Online") ? new Date() : null;
        let newOrderDoc = new Order({
            userId,
            name: name.trim(),
            phoneNo: phoneNo.trim(),
            method,
            type: ORDER_TYPES.POS,
            status: 'Delivered',
            deliveredAt: nowIso,
            orderState: "Confirmed",
            paymentStatus: method == 'Online' ? 'Pending' : 'Paid',
            paymentDate,
            orderId: uuidv4().split('-')[0].toUpperCase(),
            orderAmount: finalOrderAmount,
            discount: parseFloat(flatDiscount.toFixed(2)),
            discountPercent: parseFloat(percentDiscount.toFixed(2)),
            deliveryCharge: deliveryChargeFixed,
            totalVolumetricWeight: parseFloat(Number(req.body.totalVolumetricWeight || 0).toFixed(3)),
            gst,
            subtotal: subtotalFixed,
            items,
            comments
        });

        let updatedUser = null;
        await session.withTransaction(async () => {
            newOrderDoc = await newOrderDoc.save({ session });

            const stockEntries = [];

            for (const item of newOrderDoc.items) {
                const qty = Math.floor(Number(item.quantity));
                if (!Number.isInteger(qty) || qty <= 0) {
                    throw new ApiError(400, `Invalid quantity for product ${item.productId}`);
                }

                const variantKey = String(item.variantName || "").trim();
                if (!variantKey) {
                    throw new ApiError(400, `Missing variantName for product ${item.productId}`);
                }

                const isScratchy = !!item.isScratchy;

                if (isScratchy) {
                    const updateQuery = {
                        _id: item.productId,
                        totalStock: { $gte: qty },
                        scratchyStock: { $gte: qty },
                        [`scratchyVariants.${variantKey}`]: { $gte: qty }
                    };

                    const updateFields = {
                        $inc: {
                            totalStock: -qty,
                            scratchyStock: -qty,
                            [`scratchyVariants.${variantKey}`]: -qty
                        }
                    };

                    const selectFields = "variants scratchyVariants totalStock scratchyStock";

                    const afterDecrement = await Product.findOneAndUpdate(
                        updateQuery,
                        updateFields,
                        { new: true, session }
                    ).select(selectFields);

                    if (!afterDecrement) {
                        throw new ApiError(400, `Insufficient stock or variant "${variantKey}" not found`);
                    }

                    const updatedStock = afterDecrement.scratchyVariants.get(variantKey);
                    const previousStock = updatedStock + qty;

                    stockEntries.push({
                        orderId: newOrderDoc.orderId,
                        orderRef: newOrderDoc._id,
                        type: STOCK_TYPES.PURCHASE,
                        category: "physical",
                        variantName: variantKey,
                        quantity: qty,
                        previousStock,
                        updatedStock,
                        productId: item.productId,
                        isScratchy: true
                    });
                } else {
                    const variant = await Variant.findOneAndUpdate(
                        {
                            _id: item.variantId,
                            availableStock: { $gte: qty },
                            totalStock: { $gte: qty }
                        },
                        {
                            $inc: { availableStock: -qty, totalStock: -qty }
                        },
                        { new: true, session }
                    );

                    if (!variant) {
                        throw new ApiError(400, `Insufficient stock or variant not found for ID ${item.variantId}`);
                    }

                    let remaining = qty;
                    const allocatedSets = [];
                    let selectedSetId = "";
                    let totalCost = 0;

                    for (const set of variant.purchaseSets) {
                        if (set.availableStock > 0) {
                            const take = Math.min(remaining, set.availableStock);
                            set.availableStock -= take;
                            set.remainingStock = Math.max(0, set.remainingStock - take);
                            allocatedSets.push({
                                purchaseSetId: String(set._id),
                                quantity: take,
                                price: set.price
                            });
                            totalCost += take * set.price;
                            remaining -= take;
                            if (!selectedSetId && take > 0) {
                                selectedSetId = String(set._id);
                            }
                            if (remaining === 0) break;
                        }
                    }

                    if (remaining > 0 && variant.purchaseSets.length > 0) {
                        variant.purchaseSets[0].availableStock = Math.max(0, variant.purchaseSets[0].availableStock - remaining);
                        variant.purchaseSets[0].remainingStock = Math.max(0, variant.purchaseSets[0].remainingStock - remaining);
                        allocatedSets.push({
                            purchaseSetId: String(variant.purchaseSets[0]._id),
                            quantity: remaining,
                            price: variant.purchaseSets[0].price
                        });
                        selectedSetId = String(variant.purchaseSets[0]._id);
                        totalCost += remaining * variant.purchaseSets[0].price;
                    }

                    await variant.save({ session });

                    const avgPurchasePrice = qty > 0 ? (totalCost / qty) : 0;
                    item.purchasePrice = avgPurchasePrice;
                    item.purchaseSetId = selectedSetId;
                    item.purchaseSets = allocatedSets;

                    const product = await Product.findById(item.productId).session(session);
                    if (product) {
                        let activeSlab = product.sellingPrice?.slabs?.[0] || { quantity: 60, price: product.basePrice || 0 };
                        if (product.sellingPrice?.slabs && product.sellingPrice.slabs.length > 0) {
                            const sortedSlabs = [...product.sellingPrice.slabs].sort((a, b) => b.quantity - a.quantity);
                            for (const slab of sortedSlabs) {
                                if (qty >= slab.quantity) {
                                    activeSlab = slab;
                                    break;
                                }
                            }
                        }
                        item.appliedSlab = {
                            quantity: activeSlab.quantity,
                            price: activeSlab.price
                        };
                    }

                    await syncProductStock(item.productId, session);

                    const parentProduct = await Product.findById(item.productId).session(session);
                    const currentTotalProductStock = parentProduct ? (parentProduct.totalProductStock || parentProduct.totalStock || 0) : 0;

                    stockEntries.push({
                        orderId: newOrderDoc.orderId,
                        orderRef: newOrderDoc._id,
                        type: STOCK_TYPES.PURCHASE,
                        category: "physical",
                        variantId: variant._id,
                        variantName: variant.name,
                        purchasePrice: avgPurchasePrice,
                        quantity: qty,
                        previousStock: variant.availableStock + qty,
                        updatedStock: variant.availableStock,
                        previousPhysicalStock: variant.totalStock + qty,
                        updatedPhysicalStock: variant.totalStock,
                        totalProductStock: currentTotalProductStock,
                        productId: item.productId,
                        isScratchy: false
                    });
                }
            }

            await newOrderDoc.save({ session });

            if (stockEntries.length > 0) {
                await Stock.insertMany(stockEntries, { session });
            }

            const uniqueProductIds = new Set();
            newOrderDoc.items.forEach(it => {
                if (it.productId && it.productId._id) {
                    uniqueProductIds.add(it.productId._id.toString());
                }
            });

            const productOrderOps = Array.from(uniqueProductIds).map(productId => ({
                updateOne: {
                    filter: { _id: productId },
                    update: { $push: { orders: newOrderDoc._id } }
                }
            }));

            // console.log("Product Ids: ",productOrderOps);
            if (productOrderOps.length > 0) {
                const productResult = await Product.bulkWrite(productOrderOps, { session });
                console.log('Order pushed to products:', productResult);
            } else {
                console.warn('⚠️ No valid products found to push order');
            }

            // Add order to user
            updatedUser = await User.findByIdAndUpdate(
                userId,
                { $push: { orders: newOrderDoc._id } },
                { new: true, session }
            )
            // .select('-password -refreshToken')
            //     .populate({
            //         path: "cart",
            //         populate: {
            //             path: "items.productId",
            //             model: "Product",
            //             populate: {
            //                 path: "category",  // This is the key part
            //                 model: "SubCategory"
            //             }
            //         }
            //     })
            //     .populate("wishlist")
            //     .populate("address")
            //     .populate("orders")
            //     .exec();

            if (!updatedUser) throw new ApiError(500, "Failed to update user orders");
        });

        return res.status(201).json(
            new ApiResponse(201, { order: newOrderDoc }, "POS Order created successfully")
        );

    } catch (err) {
        throw err;
    } finally {
        session.endSession();
    }
});

/* ─────────────────────────────────────────────────────────────────────
   cancelPosOrder (v2) — Cancel POS order with scratchy variant support (API route v2 not migrated for now, but controller ready)
───────────────────────────────────────────────────────────────────── */
const cancelPosOrder = asyncHandler(async (req, res) => {
    const { orderId, reason } = req.body;
    const order = await Order.findById(orderId);
    if (!order) {
        throw new ApiError(404, 'Order not found');
    }
    if (order.status === "Cancelled") {
        throw new ApiError(400, 'Order already cancelled');
    }

    const session = await mongoose.startSession();
    try {
        await session.withTransaction(async () => {
            order.status = 'Cancelled';
            order.reason = reason;
            await order.save({ session });

            await adjustStock(order, { type: STOCK_TYPES.CANCEL, session });
            await cancelPendingPaymentsForOrder(order, session);
        });
    } finally {
        session.endSession();
    }

    return res.status(200).json(
        new ApiResponse(200, { order }, "POS Order cancelled and stock restored successfully")
    );
});

/* ─────────────────────────────────────────────────────────────────────
   createOnlineOrderV2 — Online order creation with dynamic gateway routing (PhonePe vs Razorpay)
   and stock reservation
───────────────────────────────────────────────────────────────────── */
const createOnlineOrderV2 = asyncHandler(async (req, res) => {
    const { gateway } = req.body;

    if (!gateway || !["razorpay", "phonepe"].includes(gateway)) {
        throw new ApiError(400, "Invalid or missing payment gateway selection.");
    }

    // Check gateway toggles in CompanyDetails
    const settings = await CompanyDetails.findOne();
    if (settings && settings.paymentGatewaySettings) {
        if (gateway === "phonepe" && !settings.paymentGatewaySettings.enablePhonepe) {
            throw new ApiError(400, "PhonePe payment gateway is currently disabled.");
        }
        if (gateway === "razorpay" && !settings.paymentGatewaySettings.enableRazorpay) {
            throw new ApiError(400, "Razorpay payment gateway is currently disabled.");
        }
    }

    const session = await mongoose.startSession();

    try {
        let {
            userId, cartId,
            name, email, phoneNo,
            orderAmount,
            coupon,
            comments,
            discount,
            deliveryCharge = 0,
            gst,
            subtotal,
            address,
            addressId,
            isAppOrder
        } = req.body;

        let couponData = {};
        let findCoupon = null;

        if (coupon) {
            findCoupon = await Coupon.findById(coupon);
            if (!findCoupon) {
                throw new ApiError(404, "Coupon not found");
            }

            const start = new Date(findCoupon?.startDate);
            const end = new Date(findCoupon?.endDate);
            const now = Date.now();

            if (start.getTime() > now) {
                throw new ApiError(400, "Offer not started yet");
            }

            if (end.getTime() < now) {
                throw new ApiError(400, "Coupon expired");
            }

            // Enforce oneTime and oneTimeUser constraints
            if (findCoupon?.type === "oneTimeUser") {
                if (!findCoupon.userId || findCoupon.userId.toString() !== req.user?._id?.toString()) {
                    throw new ApiError(400, "Invalid Coupon");
                }
                if (findCoupon.appliedBy?.some(c => c?.user?.toString() === req.user?._id?.toString())) {
                    throw new ApiError(400, "Coupon already redeemed once");
                }
            }
            if (findCoupon?.type === "oneTime" && findCoupon.appliedBy?.some(c => c?.user?.toString() === req.user?._id?.toString())) {
                throw new ApiError(400, "Coupon already redeemed once");
            }

            couponData = {
                coupon: findCoupon._id,
                couponType: findCoupon.type,
                couponCode: findCoupon.code
            };
        }

        cartId = req?.user?.cart;
        if (!userId || !name || !phoneNo || !cartId || !subtotal || !address) {
            throw new ApiError(400, 'Required order details missing.');
        }

        if (deliveryCharge == undefined || deliveryCharge == null || deliveryCharge < 0) {
            throw new ApiError(400, 'Delivery charge cannot be negative.');
        }

        const cart = await Cart.findOne({ _id: cartId }).populate('items.productId');
        if (!cart || cart.items.length === 0) {
            throw new ApiError(400, 'Cart is empty or not found.');
        }

        const foundAddress = await Address.findById(addressId);
        const addressDetails = {
            address: `${foundAddress?.street || ""}, ${foundAddress?.street2 || ""}, ${foundAddress?.city || ""}, ${foundAddress?.state || ""}, ${foundAddress?.pinCode || ""}`,
            address2: foundAddress?.street2,
            city: foundAddress?.city,
            state: foundAddress?.state,
            country: foundAddress?.country,
            pincode: foundAddress?.pinCode
        };

        const paymentDate = new Date();
        const newOrder = new Order({
            gateway,
            ...couponData,
            ...addressDetails,
            userId,
            name: name.trim(),
            email: email.trim(),
            phoneNo: phoneNo.trim(),
            comments,
            addressId,
            method: 'Online',
            type: 'Regular',
            status: 'New',
            paymentStatus: 'Pending',
            paymentDate,
            isAppOrder,
            orderState: "Reserved",
            abondonedOrder: true,
            orderId: uuidv4().split('-')[0].toUpperCase(),
            orderAmount,
            deliveryCharge,
            gst,
            subtotal,
            items: cart.items
        });

        // Recalculate subtotal and volumetric deliveryCharge
        let subtotal_amount = 0;
        const companyDetails = await CompanyDetails.findOne().select("deliveryChargeSettings").lean();
        const deliverySettings = companyDetails?.deliveryChargeSettings || {
            firstKgCharge: 100,
            additionalKgCharge: 70,
            volumeMultiplier: 1.2,
            volumetricDivisor: 5000
        };
        let totalConsignmentWeight = 0;
        const productWeightMap = new Map();

        for (const item of newOrder.items) {
            const qty = Math.floor(Number(item.quantity));
            if (!Number.isInteger(qty) || qty <= 0) {
                throw new Error(`Invalid quantity for product ${item.productId?._id || item.productId}: ${item.quantity}`);
            }

            const variantKey = String(item.variantName || '').trim();
            if (!variantKey) {
                throw new Error(`Missing variantName for product ${item.productId._id}`);
            }

            const prod = await Product.findOne({ _id: item.productId._id })
                .session(session)
                .populate("category")
                .exec();

            if (!prod || !prod.category) {
                throw new ApiError(400, `Product or category missing for ${item.productId._id}`);
            }

            if (!prod?.variants) {
                throw new ApiError(404, `Variants not found for product ${item?.productId?._id}`);
            }

            if (!prod.variants?.has(variantKey)) {
                throw new ApiError(404, `Variant "${variantKey}" not found for product ${item?.productId?._id}`);
            }

            const previousStock = prod.variants.get(variantKey);
            if (previousStock < qty) {
                throw new ApiError(400, `Insufficient stock for ${variantKey}`);
            }

            subtotal_amount += (item.price - (item.discount || 0)) * item.quantity;

            // Calculate volumetric weight for item
            let itemUnitVolWeight = 0;
            let itemTotalVolWeight = 0;
            let itemVolume = 0;
            let l = 0, b = 0, h = 0;

            if (prod.dimensions) {
                l = Math.max(0, Number(prod.dimensions.length) || 0);
                b = Math.max(0, Number(prod.dimensions.breadth) || 0);
                h = Math.max(0, Number(prod.dimensions.height) || 0);
                const multiplier = Number(deliverySettings.volumeMultiplier) || 1.2;
                const divisor = Number(deliverySettings.volumetricDivisor) || 5000;
                itemVolume = l * b * h * multiplier;
                itemUnitVolWeight = divisor > 0 ? (itemVolume / divisor) : 0;
                itemTotalVolWeight = itemUnitVolWeight * qty;
            }

            totalConsignmentWeight += itemTotalVolWeight;

            const pId = String(item.productId?._id || item.productId || "");
            if (pId) {
                productWeightMap.set(pId, (productWeightMap.get(pId) || 0) + itemTotalVolWeight);
            }

            item.dimensions = {
                length: l,
                breadth: b,
                height: h,
                volume: parseFloat(itemVolume.toFixed(2))
            };
            item.unitVolumetricWeight = parseFloat(itemUnitVolWeight.toFixed(3));
            item.totalVolumetricWeight = parseFloat(itemTotalVolWeight.toFixed(3));
        }

        let totalDeliveryCharge = 0;
        let additionalUnits = 0;
        const firstKg = Number(deliverySettings.firstKgCharge) || 100;
        const addKg = Number(deliverySettings.additionalKgCharge) || 70;

        for (const [pId, pWeight] of productWeightMap.entries()) {
            if (pWeight > 0) {
                if (pWeight <= 1.0) {
                    totalDeliveryCharge += firstKg;
                } else {
                    const addUnits = Math.ceil(pWeight - 1.0);
                    additionalUnits += addUnits;
                    totalDeliveryCharge += firstKg + (addUnits * addKg);
                }
            }
        }
        totalDeliveryCharge = Math.round(totalDeliveryCharge);

        newOrder.subtotal = subtotal_amount;
        newOrder.deliveryCharge = totalDeliveryCharge;
        newOrder.totalVolumetricWeight = parseFloat(totalConsignmentWeight.toFixed(3));
        newOrder.deliveryChargeBreakdown = {
            billableWeightKg: parseFloat(totalConsignmentWeight.toFixed(3)),
            firstKgCharge: Number(deliverySettings.firstKgCharge) || 100,
            additionalKgCharge: Number(deliverySettings.additionalKgCharge) || 70,
            additionalKgUnits: additionalUnits,
            calculatedCharge: totalDeliveryCharge
        };

        let discountedAmount = 0;
        if (findCoupon) {
            discountedAmount = subtotal_amount * (parseFloat(findCoupon?.percent) * 0.01);
            discountedAmount = parseFloat(discountedAmount.toFixed(2));
            if (discountedAmount >= findCoupon?.value) {
                discountedAmount = parseFloat(findCoupon?.value);
            }
        }

        newOrder.discount = discountedAmount;
        newOrder.orderAmount = (subtotal_amount - (discountedAmount || 0) + totalDeliveryCharge).toFixed(2);

        // Initiate Gateway specific payment details
        let gatewayResponse = {};
        const reqOrigin = req.headers.origin || `${req.protocol}://${req.get('host')}`;
        const backendOrigin = `${req.protocol}://${req.get('host')}`;

        if (gateway === "phonepe") {
            const tempOrderId = "PH_" + Date.now() + Math.floor(Math.random() * 1000);
            const initiateRes = await initiatePhonepePayment(
                tempOrderId,
                newOrder.orderAmount,
                newOrder.phoneNo,
                reqOrigin,
                backendOrigin
            );
            newOrder.phonepeOrderId = tempOrderId;
            gatewayResponse = {
                gateway: "phonepe",
                redirectUrl: initiateRes.redirectUrl
            };
        } else {
            // razorpay
            const razorpayOrder = await initiateRazorpayPayment(newOrder._id, newOrder.orderAmount);
            newOrder.razorpayOrderId = razorpayOrder.id;
            gatewayResponse = {
                gateway: "razorpay",
                razorpayOrderId: razorpayOrder.id,
                amount: razorpayOrder.amount,
                currency: razorpayOrder.currency,
                key: process.env.RAZORPAY_KEY_ID
            };
        }

        await session.withTransaction(async () => {
            await newOrder.save({ session });

            // deduct stock and create logs
            const stockEntries = [];
            for (const item of newOrder.items) {
                const qty = Math.floor(Number(item.quantity));
                const variantKey = String(item.variantName || "").trim();

                const afterDecrement = await Product.findOneAndUpdate(
                    {
                        _id: item.productId._id,
                        totalStock: { $gte: qty },
                        [`variants.${variantKey}`]: { $gte: qty }
                    },
                    {
                        $inc: {
                            totalStock: -qty,
                            [`variants.${variantKey}`]: -qty
                        }
                    },
                    { new: true, session }
                ).select("variants totalStock");

                if (!afterDecrement) {
                    throw new ApiError(409, `Insufficient stock for variant ${variantKey}`);
                }

                const updatedStock = afterDecrement.variants.get(variantKey);
                const previousStock = updatedStock + qty;

                stockEntries.push({
                    type: STOCK_TYPES.PURCHASE,
                    orderId: newOrder.orderId,
                    orderRef: newOrder?._id,
                    variantName: variantKey,
                    purchasePrice: item.purchasePrice || 0,
                    quantity: qty,
                    previousStock,
                    updatedStock,
                    productId: item.productId._id
                });
            }

            const createdStocks = await Stock.insertMany(stockEntries, { session });
            newOrder.stockIds = createdStocks.map(s => s._id);
            await newOrder.save({ session });

            // Create new cart, update user with new cart and delete old cart
            const newCart = new Cart({
                userId: cart.userId,
                items: cart.items,
                totalCartValue: cart.totalCartValue
            });

            await newCart.save({ session, timestamps: false });
            await User.findByIdAndUpdate(
                cart.userId,
                { cart: newCart._id },
                { new: true, session }
            );

            await Cart.findByIdAndDelete(cart._id, { session });
        });

        const updatedUser = await User.findById(cart.userId)
            .select('-password -refreshToken')
            .populate({
                path: "cart",
                populate: {
                    path: "items.productId",
                    model: "Product",
                    populate: {
                        path: "category",
                        model: "SubCategory"
                    }
                }
            })
            .populate("wishlist")
            .populate("address")
            .populate("orders")
            .exec();

        return res.status(201).json(
            new ApiResponse(201, {
                ...gatewayResponse,
                newOrderId: newOrder._id,
                user: updatedUser
            }, `${gateway.toUpperCase()} Order Created Successfully`)
        );

    } catch (err) {
        console.error('createOnlineOrderV2 error:', err);
        return res.status(500).json({ message: err.message || 'Internal server error' });
    } finally {
        session.endSession();
    }
});

/* ─────────────────────────────────────────────────────────────────────
   phonepeCallbackV2 — Handles browser returns / GET queries from PhonePe
───────────────────────────────────────────────────────────────────── */
const phonepeCallbackV2 = asyncHandler(async (req, res) => {
    const transactionId = req.query.id;
    if (!transactionId) {
        return res.status(400).send("Missing transaction identity parameter.");
    }

    try {
        const order = await Order.findOne({ phonepeOrderId: transactionId });
        if (!order) {
            return res.status(404).send("Corresponding order record not found.");
        }

        const phonepeStatus = await checkPhonepeOrderStatus(transactionId);
        const baseFrontend = process.env.FRONTEND_URL;
        const successRedirect = req.query.successRedirect || `${baseFrontend}/account?tab=orders`;
        const failureRedirect = req.query.failureRedirect || `${baseFrontend}/checkout`;

        if (phonepeStatus.isPaid) {
            const session = await mongoose.startSession();
            try {
                await session.withTransaction(async () => {
                    // Update raw tracking parameters before confirmation
                    order.phonepePaymentId = phonepeStatus.paymentId;
                    order.phonepeRawResponse = phonepeStatus.rawResponse;
                    order.phonepeUtr = phonepeStatus.utr;
                    order.phonepePaymentMode = phonepeStatus.paymentMode;
                    await order.save({ session });

                    await confirmOrderPaymentLogic(
                        order._id,
                        null,
                        null,
                        session,
                        order.userId
                    );
                });
            } finally {
                session.endSession();
            }
            return res.redirect(successRedirect);
        } else {
            return res.redirect(failureRedirect);
        }
    } catch (error) {
        console.error("PhonePe callback processing failure:", error);
        return res.status(500).send("Internal Callback handler failure");
    }
});


/* ─────────────────────────────────────────────────────────────────────
   raisePartialReturnRequest (v2)
───────────────────────────────────────────────────────────────────── */
export const raisePartialReturnRequest = asyncHandler(async (req, res) => {
    const { orderId, reason, items } = req.body;
    // console.log("req: ", items);

    if (!orderId || !mongoose.Types.ObjectId.isValid(orderId)) {
        throw new ApiError(400, "Valid Order ID is required");
    }

    if (!Array.isArray(items) || items.length === 0) {
        throw new ApiError(400, "At least one item must be selected for return");
    }

    const order = await Order.findById(orderId).populate({
        path: "items.productId",
        model: "Product"
    });

    if (!order) {
        throw new ApiError(404, "Order not found");
    }

    // Ownership check for customer requests
    if (req.user?.role === "user" && String(order.userId) !== String(req.user._id)) {
        throw new ApiError(403, "You are not authorized to raise a return on this order");
    }

    if (order.status !== "Delivered") {
        throw new ApiError(403, "Only delivered orders can be returned");
    }

    let validatedItems = [];
    for (const reqItem of items) {
        const matchedIndex = order.items.findIndex((it, index) => {
            if (reqItem?._id && it?._id?.toString() === reqItem._id.toString()) return true;
            if (reqItem?.index !== undefined && reqItem?.index !== null && (it?.index === Number(reqItem.index) || index === Number(reqItem.index))) {
                return true;
            }
            if (reqItem?.productId) {
                const sameProduct =
                    it?.productId?._id?.toString() === reqItem?.productId?.toString() ||
                    it?.productId?._id?.toString() === reqItem?.productId?._id?.toString() ||
                    it?.productId?.toString() === reqItem?.productId?.toString();
                return sameProduct &&
                    it?.variantName === reqItem?.variantName &&
                    Boolean(it?.isScratchy) === Boolean(reqItem?.isScratchy);
            }
            return false;
        });

        const matchedItem = matchedIndex !== -1 ? order.items[matchedIndex] : null;

        if (!matchedItem) {
            throw new ApiError(400, `Item ${reqItem.fullName || reqItem?.productId?.fullName || 'selected'} not found in order`);
        }

        const alreadyReturnedQty = Math.max(0, Math.floor(Number(matchedItem.returnQuantity || 0)));
        const hasPendingRequest = matchedItem.returnStatus === "Pending" && Boolean(matchedItem.partialReturnRequest);
        const remainingReturnableQty = Math.max(0, Number(matchedItem.quantity || 0) - alreadyReturnedQty);

        if (hasPendingRequest) {
            throw new ApiError(400, `Item "${matchedItem.fullName || matchedItem?.productId?.fullName}" already has an active pending return request`);
        }

        if (remainingReturnableQty <= 0) {
            throw new ApiError(400, `Item "${matchedItem.fullName || matchedItem?.productId?.fullName}" has already been fully returned`);
        }

        const reqQty = Math.floor(Number(reqItem.quantity));
        if (!Number.isInteger(reqQty) || reqQty <= 0) {
            throw new ApiError(400, `Valid return quantity (>= 1) is required for ${matchedItem?.fullName || matchedItem?.productId?.fullName}`);
        }

        if (reqQty > remainingReturnableQty) {
            throw new ApiError(400, `Return quantity (${reqQty}) cannot exceed remaining returnable quantity (${remainingReturnableQty}) for ${matchedItem?.fullName || matchedItem?.productId?.fullName}`);
        }

        // Build proportional purchaseSets slice totaling reqQty (for accurate FIFO batch restock)
        let remainingSlice = reqQty;
        const slicedPurchaseSets = [];
        for (const alloc of (matchedItem.purchaseSets || [])) {
            if (remainingSlice <= 0) break;
            const take = Math.min(remainingSlice, Math.max(0, Math.floor(Number(alloc.quantity || 0))));
            if (take > 0) {
                slicedPurchaseSets.push({
                    purchaseSetId: alloc.purchaseSetId,
                    quantity: take,
                    price: alloc.price
                });
                remainingSlice -= take;
            }
        }

        validatedItems.push({
            index: matchedItem?.index !== undefined ? matchedItem.index : matchedIndex,
            productId: matchedItem.productId?._id || matchedItem.productId,
            variantId: matchedItem.variantId?._id || matchedItem.variantId,
            sku: matchedItem?.sku || String(matchedItem?._id || ""),
            fullName: matchedItem?.fullName || matchedItem?.productId?.fullName,
            basePrice: matchedItem?.basePrice,
            variantName: matchedItem?.variantName,
            quantity: reqQty,
            isScratchy: Boolean(matchedItem?.isScratchy),
            price: Number(matchedItem?.price || 0),
            discount: Number(matchedItem?.discount || 0),
            discountPercent: Number(matchedItem?.discountPercent || 0),
            discountType: matchedItem?.discountType || "flat",
            gst: Number(matchedItem?.gst || 0),
            purchasePrice: Number(matchedItem?.purchasePrice || 0),
            purchaseSetId: matchedItem?.purchaseSetId,
            purchaseSets: slicedPurchaseSets,
            returnStatus: "Pending"
        });
    }

    // console.log("order det/ails", order?.shiprocketOrderId, req.shiprocketToken)

    // Map against Shiprocket forward order details if present using service
    if (order?.shiprocketOrderId && req.shiprocketToken) {
        try {
            const shipData = await getShiprocketOrderDetails(order?.shiprocketOrderId, req.shiprocketToken);
            // console.log("shipData: ", shipData)
            if (shipData && Array.isArray(shipData?.products)) {
                validatedItems.forEach(item => {
                    const itemName = item?.fullName + (item?.variantName ? `\n , ${item?.variantName}` : "")
                    const srProd = shipData?.products.find(p => {
                        return p?.sku == item?.sku || p?.sku == item?._id?.toString()
                            || p?.name == itemName
                            || p?.name == itemName.slice(0, 200)
                    });


                    if (srProd && srProd?.product_id) {
                        item.product_id = srProd?.product_id;
                        item.sku = srProd?.sku;
                    }

                    // console.log("item: ", item)
                });
            }
        } catch (srErr) {
            console.warn("Shiprocket product mapping warning:", srErr?.response?.data || srErr?.message);
        }
    }

    // return res.status(201).json(
    //     new ApiResponse(200, "Order response", validatedItems)
    // )

    const partialRequest = new PartialRequests({
        type: "Partial Return",
        isRaised: true,
        raisedAt: new Date().toISOString(),
        isResolved: false,
        status: "Pending",
        reason: reason || "Partial Return Requested",
        items: validatedItems,
        orderRef: order._id
    });

    await partialRequest.save();

    for (const reqItem of validatedItems) {
        const itemIdx = order.items.findIndex((it, index) => {
            if (reqItem?.index !== undefined && reqItem?.index !== null && (it?.index === Number(reqItem.index) || index === Number(reqItem.index))) {
                return true;
            }
            if (reqItem?.productId) {
                const sameProduct =
                    it?.productId?._id?.toString() === reqItem?.productId?.toString() ||
                    it?.productId?._id?.toString() === reqItem?.productId?._id?.toString() ||
                    it?.productId?.toString() === reqItem?.productId?.toString();
                return sameProduct &&
                    it?.variantName === reqItem?.variantName &&
                    Boolean(it?.isScratchy) === Boolean(reqItem?.isScratchy);
            }
            return false;
        });

        // console.log("itemIdx: ", itemIdx)
        if (itemIdx !== -1) {
            order.items[itemIdx].index = reqItem?.index;
            order.items[itemIdx].product_id = reqItem?.product_id;
            order.items[itemIdx].partialReturnRequest = partialRequest._id;
            order.items[itemIdx].returnStatus = "Pending";
        }
    }

    order.partialReturnRequests.push(partialRequest._id);
    order.markModified("items");
    order.markModified("partialReturnRequests");
    await order.save();

    return res.status(201).json(
        new ApiResponse(201, { partialRequest, order }, "Partial return request raised successfully")
    );
});

/* ─────────────────────────────────────────────────────────────────────
   getPaginatedPartialRequests (v2)
───────────────────────────────────────────────────────────────────── */
export const getPaginatedPartialRequests = asyncHandler(async (req, res) => {
    const {
        page = 1,
        limit = 10,
        status,
        startDate,
        endDate
    } = req.query;

    const searchQuery = req?.query?.searchQuery?.trim();
    const parsedPage = Math.max(1, parseInt(page));
    const parsedLimit = Math.min(100, Math.max(1, parseInt(limit)));
    const skip = (parsedPage - 1) * parsedLimit;

    const baseFilter = {};

    if (startDate && endDate) {
        baseFilter.createdAt = {
            $gte: new Date(`${startDate}T00:00:00+05:30`),
            $lte: new Date(`${endDate}T23:59:59.999+05:30`)
        };
    }

    if (searchQuery) {
        delete baseFilter.createdAt;
        const words = searchQuery.split(/\s+/).filter(Boolean);
        const regexArray = words.map(w => new RegExp(w, "i"));

        const matchingOrders = await Order.find({
            $or: [
                { orderId: { $in: regexArray } },
                { phoneNo: { $in: regexArray } }
            ]
        }).select("_id").lean();

        const matchingOrderIds = matchingOrders.map(o => o._id);

        baseFilter.$or = [
            { $and: regexArray.map(r => ({ reason: r })) },
            { orderRef: { $in: matchingOrderIds } }
        ];
    }

    const filter = { ...baseFilter };
    if (status && status !== "all") {
        filter.status = status;
    }

    const [
        requests,
        totalCount,
        pendingCount,
        acceptedCount,
        rejectedCount,
        holdCount
    ] = await Promise.all([
        PartialRequests.find(filter)
            .populate({
                path: "orderRef",
                select: "orderId phoneNo name email phone orderAmount method",
            })
            .populate("returnOrderRef", "-items -scans -returnData")
            .populate("resolvedBy", "name email phone role")
            .populate("reopenedBy", "name email phone role")
            .populate("holdBy", "name email phone role")
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(parsedLimit)
            .lean(),

        PartialRequests.countDocuments(baseFilter),
        PartialRequests.countDocuments({ ...baseFilter, status: "Pending" }),
        PartialRequests.countDocuments({ ...baseFilter, status: "Accepted" }),
        PartialRequests.countDocuments({ ...baseFilter, status: "Rejected" }),
        PartialRequests.countDocuments({ ...baseFilter, status: "Hold" }),
    ]);

    const filteredCountMap = {
        Pending: pendingCount,
        Accepted: acceptedCount,
        Rejected: rejectedCount,
        Hold: holdCount,
    };
    const activeTotal = (status && status !== "all") ? (filteredCountMap[status] ?? 0) : totalCount;
    const totalPages = Math.max(1, Math.ceil(activeTotal / parsedLimit));

    return res.status(200).json(
        new ApiResponse(200, {
            requests,
            totalCount,
            pendingCount,
            acceptedCount,
            rejectedCount,
            holdCount,
            pagination: {
                page: parsedPage,
                limit: parsedLimit,
                totalPages,
                hasNextPage: parsedPage < totalPages,
                hasPrevPage: parsedPage > 1
            }
        }, "Partial return requests fetched successfully")
    );
});

/* ─────────────────────────────────────────────────────────────────────
   rejectPartialReturnRequest (v2)
───────────────────────────────────────────────────────────────────── */
export const rejectPartialReturnRequest = asyncHandler(async (req, res) => {
    if (req.user?.role === "user") {
        throw new ApiError(403, "Only admin/staff can reject partial return requests");
    }

    const { requestId, reason } = req.body;

    if (!requestId || !mongoose.Types.ObjectId.isValid(requestId)) {
        throw new ApiError(400, "Valid Request ID is required");
    }

    const partialRequest = await PartialRequests.findById(requestId);
    if (!partialRequest) {
        throw new ApiError(404, "Partial return request not found");
    }

    if (partialRequest.isResolved) {
        throw new ApiError(400, "Partial return request is already resolved");
    }

    partialRequest.status = "Rejected";
    partialRequest.isResolved = true;
    partialRequest.resolvedAt = new Date().toISOString();
    partialRequest.resolvedBy = req.user?._id;
    if (reason) {
        partialRequest.reason = `${partialRequest.reason || ''} [Rejection Reason: ${reason}]`;
    }
    await partialRequest.save();

    const order = await Order.findById(partialRequest.orderRef);
    if (order) {
        order.items.forEach(it => {
            if (it.partialReturnRequest?.toString() === partialRequest._id.toString()) {
                const prevReturned = Math.max(0, Math.floor(Number(it.returnQuantity || 0)));
                it.returnStatus = prevReturned > 0 ? "Partially Returned" : "Rejected";
                it.partialReturnRequest = undefined;
            }
        });
        order.markModified("items");
        await order.save();
    }

    return res.status(200).json(
        new ApiResponse(200, { partialRequest }, "Partial return request rejected successfully")
    );
});

/* ─────────────────────────────────────────────────────────────────────
   holdPartialReturnRequest (v2)
───────────────────────────────────────────────────────────────────── */
export const holdPartialReturnRequest = asyncHandler(async (req, res) => {
    if (req.user?.role === "user") {
        throw new ApiError(403, "Only admin/staff can place partial return requests on hold");
    }

    const { requestId } = req.body;

    if (!requestId || !mongoose.Types.ObjectId.isValid(requestId)) {
        throw new ApiError(400, "Valid Request ID is required");
    }

    const partialRequest = await PartialRequests.findById(requestId);
    if (!partialRequest) {
        throw new ApiError(404, "Partial return request not found");
    }

    if (partialRequest.status !== "Pending") {
        throw new ApiError(400, "Only Pending requests can be placed on Hold");
    }

    partialRequest.status = "Hold";
    partialRequest.isResolved = false;
    partialRequest.holdBy = req.user?._id;
    partialRequest.holdAt = new Date();
    await partialRequest.save();

    const order = await Order.findById(partialRequest.orderRef);
    if (order) {
        order.items.forEach(it => {
            if (it.partialReturnRequest?.toString() === partialRequest._id.toString()) {
                it.returnStatus = "Pending";
            }
        });
        order.markModified("items");
        await order.save();
    }

    const updatedRequest = await PartialRequests.findById(requestId)
        .populate({
            path: "orderRef",
            select: "orderId userId phoneNo status shippingAddress totalAmount type",
            populate: { path: "userId", select: "name email phone role" }
        })
        .populate("returnOrderRef", "orderId status returnData shippingStatus")
        .populate("items.productId", "fullName photos price sku")
        .populate("replies.messagedBy", "name email phone role")
        .populate("resolvedBy", "name email phone role")
        .populate("reopenedBy", "name email phone role")
        .populate("holdBy", "name email phone role")
        .lean();

    return res.status(200).json(
        new ApiResponse(200, { partialRequest: updatedRequest }, "Partial return request placed on Hold successfully")
    );
});

/* ─────────────────────────────────────────────────────────────────────
   acceptPartialReturnRequest (v2)
───────────────────────────────────────────────────────────────────── */
export const acceptPartialReturnRequest = asyncHandler(async (req, res) => {
    if (req.user?.role === "user") {
        throw new ApiError(403, "Only admin/staff can accept partial return requests");
    }

    const { requestId, phoneNo } = req.body;

    if (!requestId || !mongoose.Types.ObjectId.isValid(requestId)) {
        throw new ApiError(400, "Valid Request ID is required");
    }

    const partialRequest = await PartialRequests.findById(requestId);
    if (!partialRequest) {
        throw new ApiError(404, "Partial return request not found");
    }

    if (partialRequest.isResolved || !["Pending", "Hold"].includes(partialRequest.status)) {
        throw new ApiError(400, "Partial return request is already resolved or cannot be accepted");
    }

    let order = await Order.findById(partialRequest.orderRef)
        .populate({ path: "userId", select: "-password -refreshToken" })
        .populate("addressId");

    if (!order) {
        throw new ApiError(404, "Parent order not found");
    }

    const session = await mongoose.startSession();
    let newReturnOrder = null;
    // return res.status(200).json(
    //     new ApiResponse(200, {}, "Partial return request accepted successfully")
    // );
    try {
        // Branch A: No Shiprocket Forward Order
        if (!order.shiprocketOrderId) {
            await session.withTransaction(async () => {
                const returnOrderIdStr = `PR${(order?.returnOrderRef?.length || 0) + 1}_${order.orderId}`;

                // Original parent order net subtotal (after per-item discounts) for proportional global discount
                const parentNetSubtotal = (order?.items || []).reduce((acc, it) => {
                    const unitNet = Math.max(0, Number(it?.price || 0) - Number(it?.discount || 0));
                    return acc + (unitNet * Number(it?.quantity || 0));
                }, 0);

                // Returned items net subtotal (after per-item discounts)
                const returnSubtotal = parseFloat(
                    (partialRequest?.items || []).reduce((acc, it) => {
                        const unitNet = Math.max(0, Number(it?.price || 0) - Number(it?.discount || 0));
                        return acc + (unitNet * Number(it?.quantity || 0));
                    }, 0).toFixed(2)
                );

                // Value-based proration of global/coupon order discount
                const parentOrderDiscount = Math.max(0, Number(order?.discount || 0));
                const proratedOrderDiscount = parentNetSubtotal > 0 && parentOrderDiscount > 0
                    ? parseFloat(((parentOrderDiscount * returnSubtotal) / parentNetSubtotal).toFixed(2))
                    : 0;
                const totalReturnAmount = parseFloat(Math.max(0, returnSubtotal - proratedOrderDiscount).toFixed(2));

                newReturnOrder = new Order({
                    orderId: returnOrderIdStr,
                    type: ORDER_TYPES.PARTIAL_RETURN || "Partial Return",
                    status: "Returned",
                    orderState: "Confirmed",
                    paymentStatus: "Pending",
                    userId: order?.userId?._id || order?.userId,
                    items: partialRequest?.items,
                    name: order?.name,
                    phoneNo: order?.phoneNo || phoneNo,
                    email: order?.email,
                    address: order?.address,
                    city: order?.city,
                    state: order?.state,
                    pincode: order?.pincode,
                    country: order?.country,
                    addressId: order?.addressId?._id || order?.addressId,
                    method: order?.method,
                    gst: order?.gst || "",
                    subtotal: returnSubtotal,
                    discount: proratedOrderDiscount,
                    orderAmount: totalReturnAmount,
                    amountPaid: 0,
                    remainingAmount: totalReturnAmount,
                    deliveredAt: new Date().toISOString(),
                    shippingStatus: "Returned",
                    partialReturnRequests: [requestId]
                });

                await newReturnOrder.save({ session });

                // Link return order to User's orders array
                if (order?.userId) {
                    await User.findByIdAndUpdate(
                        order.userId?._id || order.userId,
                        { $addToSet: { orders: newReturnOrder._id } },
                        { session }
                    );
                }

                await adjustStock(newReturnOrder, {
                    type: STOCK_TYPES.RETURN,
                    session
                });

                partialRequest.status = "Accepted";
                partialRequest.isResolved = true;
                partialRequest.resolvedAt = new Date().toISOString();
                partialRequest.resolvedBy = req.user?._id;
                partialRequest.returnOrderRef = newReturnOrder._id;
                await partialRequest.save({ session });

                partialRequest?.items?.forEach(reqIt => {
                    const parentIt = order?.items?.find((it, index) => {
                        if (reqIt?.index !== undefined && reqIt?.index !== null && (it?.index === Number(reqIt.index) || index === Number(reqIt.index))) {
                            return true;
                        }
                        if (reqIt?.productId) {
                            const sameProduct =
                                it?.productId?._id?.toString() === reqIt?.productId?.toString() ||
                                it?.productId?._id?.toString() === reqIt?.productId?._id?.toString() ||
                                it?.productId?.toString() === reqIt?.productId?.toString();
                            return sameProduct &&
                                it?.variantName === reqIt?.variantName &&
                                Boolean(it?.isScratchy) === Boolean(reqIt?.isScratchy);
                        }
                        return false;
                    });
                    if (parentIt) {
                        const prevReturned = Math.max(0, Math.floor(Number(parentIt.returnQuantity || 0)));
                        const newCumulativeReturned = Math.min(
                            Number(parentIt.quantity || 0),
                            prevReturned + Math.max(0, Math.floor(Number(reqIt.quantity || 0)))
                        );
                        parentIt.returnQuantity = newCumulativeReturned;
                        parentIt.isReturned = newCumulativeReturned >= Number(parentIt.quantity || 0);
                        parentIt.returnStatus = parentIt.isReturned ? "Returned" : "Partially Returned";
                        parentIt.partialReturnRequest = undefined;
                        parentIt.returnOrderRef = newReturnOrder._id;
                    }
                });

                order.returnOrderRef.push(newReturnOrder._id);
                order.markModified("items");
                order.markModified("returnOrderRef");
                await order.save({ session });
            });

            return res.status(200).json(
                new ApiResponse(200, { partialRequest, returnOrder: newReturnOrder }, "Partial return accepted successfully")
            );
        }

        // Branch B: Shiprocket Order Exists using service
        const orderData = await getShiprocketOrderDetails(order.shiprocketOrderId, req.shiprocketToken);
        if (!orderData) {
            throw new ApiError(404, "Shiprocket forward order details not found");
        }

        const order_items = partialRequest.items.map(reqIt => {
            const matchedSrProd = orderData?.products?.find(p => p?.product_id === reqIt?.product_id);
            let itemName = reqIt?.fullName + (reqIt?.variantName ? `\n , ${reqIt?.variantName}` : "")
            return {
                name: matchedSrProd?.name || itemName,
                sku: matchedSrProd?.sku || reqIt?.sku,
                selling_price: matchedSrProd?.selling_price || reqIt?.price,
                units: matchedSrProd?.quantity || reqIt?.quantity,
                qc_enable: false
            };
        });

        const returnOrderIdStr = `PR${order?.returnOrderRef?.length + 1}_${order.orderId}`;
        const totalReturnAmount = order_items.reduce((acc, it) => acc + (Number(it.selling_price) * Number(it.units)), 0);

        const payload = {
            order_id: returnOrderIdStr,
            order_date: orderData?.order_date,
            channel_id: orderData?.channel_id,
            pickup_customer_name: orderData?.customer_name,
            pickup_email: orderData?.customer_email,
            pickup_phone: order?.phoneNo || phoneNo || orderData?.customer_phone,
            pickup_address: orderData?.customer_address,
            pickup_address_2: orderData?.customer_address_2,
            pickup_city: orderData?.customer_city,
            pickup_state: orderData?.customer_state,
            pickup_country: orderData?.customer_country,
            pickup_pincode: orderData?.customer_pincode,
            shipping_customer_name: orderData?.pickup_address?.name,
            shipping_email: orderData?.pickup_address?.email,
            shipping_phone: orderData?.pickup_address?.phone,
            shipping_address: orderData?.pickup_address?.address,
            shipping_address_2: orderData?.pickup_address?.address_2,
            shipping_city: orderData?.pickup_address?.city,
            shipping_country: orderData?.pickup_address?.country,
            shipping_pincode: orderData?.pickup_address?.pin_code,
            shipping_state: orderData?.pickup_address?.state,
            order_items: order_items,
            payment_method: orderData?.payment_method,
            sub_total: totalReturnAmount,
            weight: orderData?.shipments?.weight || 0.5,
            length: orderData?.shipments?.length || 10,
            breadth: orderData?.shipments?.breadth || 10,
            height: orderData?.shipments?.height || 10,
            request_pickup: true
        };

        const data = await createShiprocketReturnOrder(payload, req.shiprocketToken);

        if (data?.status_code !== 21) {
            throw new ApiError(500, `Could not create partial return order on Shiprocket: ${data?.status || 'Failed'}`);
        }

        newReturnOrder = new Order({
            orderId: returnOrderIdStr,
            type: ORDER_TYPES.PARTIAL_RETURN || "Partial Return",
            status: "Return Initiated",
            userId: order.userId?._id || order.userId,
            items: partialRequest.items,
            name: order?.name,
            phoneNo: order?.phoneNo || phoneNo,
            email: order?.email,
            address: order?.address,
            city: order?.city,
            state: order?.state,
            pincode: order?.pincode,
            country: order?.country,
            addressId: order?.addressId?._id || order?.addressId,
            method: order?.method,
            orderAmount: totalReturnAmount,
            subtotal: totalReturnAmount,
            shipmentId: data?.shipment_id,
            shiprocketOrderId: data?.order_id,
            shiprocketChannelId: data?.channel_order_id,
            shiprocketOrderCreatedAt: new Date(),
            returnData: {
                ...data,
                isReturnInitiated: true,
                orderId: returnOrderIdStr,
                shippingStatus: "Return Order Created"
            },
            shippingStatus: data?.status || "Return Order Created",
            partialReturnRequests: [requestId]
        });

        await newReturnOrder.save();

        // Link return order to User's orders array
        if (order?.userId) {
            await User.findByIdAndUpdate(
                order.userId?._id || order.userId,
                { $addToSet: { orders: newReturnOrder._id } }
            );
        }

        partialRequest.status = "Accepted";
        partialRequest.isResolved = true;
        partialRequest.resolvedAt = new Date().toISOString();
        partialRequest.resolvedBy = req.user?._id;
        partialRequest.returnOrderRef = newReturnOrder._id;
        await partialRequest.save();

        partialRequest.items.forEach(reqIt => {
            const parentIt = order.items.find((it, index) => {
                return (reqIt?._id ? it?._id?.toString() == reqIt?._id?.toString() : false) ||
                    (reqIt?.index
                        ? (it?.index == reqIt?.index || index == reqIt?.index) : false
                    ) ||
                    (reqIt?.productId ? (
                        (
                            it?.productId?._id?.toString() == reqIt?.productId?.toString() ||
                            it?.productId?._id?.toString() == reqIt?.productId?._id?.toString() ||
                            it?.productId?.toString() == reqIt?.productId?.toString()
                            // ||
                            // it?.product_id == reqIt?.product_id
                        ) &&
                        it?.variantName == reqIt?.variantName) &&
                        (it?.isScratchy?.toString() == reqIt?.isScratchy?.toString())
                        : false
                    );
            });
            if (parentIt) {
                // parentIt.isReturned = true;
                parentIt.returnStatus = "Return Accepted";
                parentIt.returnOrderRef = newReturnOrder._id;
            }
        });

        order.returnOrderRef.push(newReturnOrder._id);
        order.markModified("items");
        order.markModified("returnOrderRef");
        await order.save();

        return res.status(200).json(
            new ApiResponse(200, { partialRequest, returnOrder: newReturnOrder }, "Partial Return Order created with Shiprocket successfully")
        );

    } finally {
        session.endSession();
    }
});

/* ─────────────────────────────────────────────────────────────────────
   getPartialReturnRequestById (v2)
───────────────────────────────────────────────────────────────────── */
export const getPartialReturnRequestById = asyncHandler(async (req, res) => {
    const { id } = req.params;

    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
        throw new ApiError(400, "Valid Request ID is required");
    }

    const partialRequest = await PartialRequests.findById(id)
        .populate({
            path: "orderRef",
            populate: [
                { path: "userId", select: "name email phone role" },
                { path: "addressId" },
                {
                    path: "items.productId",
                    select: "name fullName images photos price sku"
                }
            ]
        })
        .populate({
            path: "returnOrderRef",
            populate: [
                { path: "userId", select: "name email phone role" },
                { path: "addressId" },
                {
                    path: "items.productId",
                    select: "name fullName images photos price sku"
                }
            ]
        })
        .populate("items.productId", "name fullName images photos price sku")
        .populate("replies.messagedBy", "name email phone role")
        .populate("resolvedBy", "name email phone role")
        .populate("reopenedBy", "name email phone role")
        .populate("holdBy", "name email phone role")
        .lean();

    if (!partialRequest) {
        throw new ApiError(404, "Partial return request not found");
    }

    return res.status(200).json(
        new ApiResponse(200, { partialRequest }, "Partial return request fetched successfully")
    );
});

/* ─────────────────────────────────────────────────────────────────────
   sendPartialReturnReply (v2)
───────────────────────────────────────────────────────────────────── */
export const sendPartialReturnReply = asyncHandler(async (req, res) => {
    const { requestId, message } = req.body;

    if (!requestId || !mongoose.Types.ObjectId.isValid(requestId)) {
        throw new ApiError(400, "Valid Request ID is required");
    }

    if (!message || message.trim() === "") {
        throw new ApiError(400, "Message content cannot be empty");
    }

    const partialRequest = await PartialRequests.findById(requestId);
    if (!partialRequest) {
        throw new ApiError(404, "Partial return request not found");
    }

    const reply = {
        message: message.trim(),
        messagedBy: req.user._id,
        messagedAt: new Date()
    };

    partialRequest.replies.push(reply);
    await partialRequest.save();

    const updatedRequest = await PartialRequests.findById(requestId)
        .populate({
            path: "orderRef",
            select: "orderId userId phoneNo status shippingAddress totalAmount type",
            populate: { path: "userId", select: "name email phone role" }
        })
        .populate("returnOrderRef", "orderId status returnData shippingStatus")
        .populate("items.productId", "fullName photos price sku")
        .populate("replies.messagedBy", "name email phone role")
        .populate("resolvedBy", "name email phone role")
        .populate("reopenedBy", "name email phone role")
        .populate("holdBy", "name email phone role")
        .lean();

    return res.status(200).json(
        new ApiResponse(200, { partialRequest: updatedRequest }, "Reply sent successfully")
    );
});

/* ─────────────────────────────────────────────────────────────────────
   getPartialReturnRequestsByOrderId (v2)
───────────────────────────────────────────────────────────────────── */
export const getPartialReturnRequestsByOrderId = asyncHandler(async (req, res) => {
    const { orderId } = req.params;

    if (!orderId || !mongoose.Types.ObjectId.isValid(orderId)) {
        throw new ApiError(400, "Valid Order ID is required");
    }

    const requests = await PartialRequests.find({ orderRef: orderId })
        // .populate("items.productId", "name fullName images")
        // .populate("replies.messagedBy", "name email phone role")
        .lean();

    return res.status(200).json(
        new ApiResponse(200, { requests }, "Partial return requests fetched successfully")
    );
});

/* ─────────────────────────────────────────────────────────────────────
   initiateOrderRefund (v2)
   Triggers payment-record-level refund (Razorpay / PhonePe / HDFC / Manual)
───────────────────────────────────────────────────────────────────── */
export const initiateOrderRefund = asyncHandler(async (req, res) => {
    const { orderId, paymentId, refundAmount, refundNotes } = req.body;

    if (!orderId || !mongoose.Types.ObjectId.isValid(orderId)) {
        throw new ApiError(400, "Valid Order ID is required");
    }

    const parsedRefundAmount = parseFloat(refundAmount);
    if (isNaN(parsedRefundAmount) || parsedRefundAmount <= 0) {
        throw new ApiError(400, "Refund amount must be a positive number");
    }

    const order = await Order.findById(orderId);
    if (!order) {
        throw new ApiError(404, "Order not found");
    }

    let refundResult = null;
    let gatewayUsed = null;
    let updatedPayment = null;

    if (paymentId) {
        if (!mongoose.Types.ObjectId.isValid(paymentId)) {
            throw new ApiError(400, "Valid Payment ID is required");
        }

        const payment = await Payment.findById(paymentId);
        if (!payment) {
            throw new ApiError(404, "Payment record not found");
        }

        const belongsToOrder =
            String(payment.orderRef || "") === String(order._id) ||
            (order.orderId && String(payment.orderId || "") === String(order.orderId));

        if (!belongsToOrder) {
            throw new ApiError(400, "Payment record does not belong to this order");
        }

        if (payment.status !== "Paid") {
            throw new ApiError(400, `Cannot refund a payment with status "${payment.status}". Only Paid payments can be refunded.`);
        }

        const alreadyRefunded = Number(payment.refundAmount || 0);
        const remainingRefundable = parseFloat((Number(payment.amount || 0) - alreadyRefunded).toFixed(2));

        if (remainingRefundable <= 0) {
            throw new ApiError(400, "This payment record has already been fully refunded.");
        }

        if (parsedRefundAmount > remainingRefundable) {
            throw new ApiError(400, `Refund amount cannot exceed remaining refundable amount of ₹${remainingRefundable.toFixed(2)} for this payment.`);
        }

        const effectiveGateway = payment.gateway || null;

        if (payment.method === "Online" && effectiveGateway === "razorpay") {
            const rzpPayId = payment.razorpayPaymentId || payment.paymentId || order.razorpayPaymentId;
            if (!rzpPayId) {
                throw new ApiError(400, "Razorpay payment ID not found on this payment record.");
            }
            gatewayUsed = "razorpay";
            refundResult = await refundRazorpayPayment(rzpPayId, parsedRefundAmount);
        } else if (payment.method === "Online" && effectiveGateway === "phonepe") {
            const ppOrderId = payment.phonepeOrderId || order.phonepeOrderId;
            if (!ppOrderId) {
                throw new ApiError(400, "PhonePe order ID not found on this payment record.");
            }
            gatewayUsed = "phonepe";
            refundResult = await refundPhonepePayment(ppOrderId, parsedRefundAmount);
        } else if (payment.method === "Online" && effectiveGateway === "hdfc") {
            const hdfcOrdId = payment.hdfcOrderId || order.hdfcOrderId || String(payment._id);
            gatewayUsed = "hdfc";
            refundResult = await refundHdfcPayment(hdfcOrdId, parsedRefundAmount);
        } else {
            // Manual / Offline Paid payments (Cash, UPI, Bank Transfer, Cheque, etc.)
            gatewayUsed = "manual";
            refundResult = {
                success: true,
                isConfirmed: true,
                refundId: `MANUAL_${Date.now()}`
            };
        }

        if (!refundResult?.success) {
            const errMsg = typeof refundResult?.error === 'object'
                ? refundResult.error.description || JSON.stringify(refundResult.error)
                : refundResult?.error || "Unknown gateway error";
            throw new ApiError(502, `Gateway refund failed: ${errMsg}`);
        }

        const refundStatus = refundResult.isConfirmed ? "Success" : "Pending";

        payment.refundAmount = parseFloat((alreadyRefunded + parsedRefundAmount).toFixed(2));
        payment.refundId = refundResult.refundId;
        payment.refundStatus = refundStatus;
        payment.refundedAt = new Date();
        payment.refundedBy = req.user?._id;
        if (refundNotes) {
            payment.refundNotes = String(refundNotes).trim();
        }
        updatedPayment = await payment.save();

        order.refundedAt = new Date();
        order.refundedBy = req.user?._id;
        await recalculateOrderRefundTotals(order, refundResult.refundId);
    } else {
        // Legacy fallback when no Payment record ID is provided
        const maxRefundable = parseFloat((Number(order.amountPaid || order.orderAmount || 0) - Number(order.refundAmount || 0)).toFixed(2));
        if (parsedRefundAmount > maxRefundable) {
            throw new ApiError(400, `Refund amount cannot exceed remaining refundable amount (₹${maxRefundable.toFixed(2)})`);
        }

        if (order.razorpayPaymentId) {
            gatewayUsed = "razorpay";
            refundResult = await refundRazorpayPayment(order.razorpayPaymentId, parsedRefundAmount);
        } else if (order.phonepeOrderId) {
            gatewayUsed = "phonepe";
            refundResult = await refundPhonepePayment(order.phonepeOrderId, parsedRefundAmount);
        } else if (order.hdfcOrderId) {
            gatewayUsed = "hdfc";
            refundResult = await refundHdfcPayment(order.hdfcOrderId, parsedRefundAmount);
        } else {
            throw new ApiError(400, "Please select a payment record to refund.");
        }

        if (!refundResult?.success) {
            const errMsg = typeof refundResult?.error === 'object'
                ? refundResult.error.description || JSON.stringify(refundResult.error)
                : refundResult?.error || "Unknown gateway error";
            throw new ApiError(502, `Gateway refund failed: ${errMsg}`);
        }

        order.refundId = refundResult.refundId;
        order.refundAmount = parseFloat((Number(order.refundAmount || 0) + parsedRefundAmount).toFixed(2));
        if (!refundResult.isConfirmed) {
            order.refundStatus = "Pending";
        } else {
            order.refundStatus = order.refundAmount >= (order.amountPaid || order.orderAmount) ? "Success" : "Partial";
        }
        order.refundedAt = new Date();
        order.refundedBy = req.user?._id;
        await order.save();
    }

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                refundId: refundResult.refundId,
                refundAmount: parsedRefundAmount,
                totalOrderRefunded: order.refundAmount,
                refundStatus: order.refundStatus,
                gateway: gatewayUsed,
                payment: updatedPayment
            },
            refundResult.isConfirmed
                ? "Refund processed successfully"
                : "Refund initiated and awaiting gateway confirmation"
        )
    );
});

/* ─────────────────────────────────────────────────────────────────────
   reopenPartialReturnRequest (v2)
───────────────────────────────────────────────────────────────────── */
export const reopenPartialReturnRequest = asyncHandler(async (req, res) => {
    const { requestId } = req.body;

    if (!requestId || !mongoose.Types.ObjectId.isValid(requestId)) {
        throw new ApiError(400, "Valid Request ID is required");
    }

    const partialRequest = await PartialRequests.findById(requestId);
    if (!partialRequest) {
        throw new ApiError(404, "Partial return request not found");
    }

    partialRequest.status = "Pending";
    partialRequest.isResolved = false;
    partialRequest.reopenedBy = req.user?._id;
    partialRequest.reopenedAt = new Date();
    // partialRequest.resolvedBy = undefined;
    // partialRequest.resolvedAt = undefined;
    partialRequest.holdBy = undefined;
    partialRequest.holdAt = undefined;

    await partialRequest.save();

    const order = await Order.findById(partialRequest.orderRef);
    if (order) {
        order.items.forEach(it => {
            if (it.partialReturnRequest?.toString() === partialRequest._id.toString()) {
                it.returnStatus = "Pending";
            }
        });
        order.markModified("items");
        await order.save();
    }

    const updatedRequest = await PartialRequests.findById(requestId)
        .populate({
            path: "orderRef",
            select: "orderId userId phoneNo status shippingAddress totalAmount type",
            populate: { path: "userId", select: "name email phone role" }
        })
        .populate("returnOrderRef", "orderId status returnData shippingStatus")
        .populate("items.productId", "fullName photos price sku")
        .populate("replies.messagedBy", "name email phone role")
        .lean();

    return res.status(200).json(
        new ApiResponse(200, { partialRequest: updatedRequest }, "Partial return request reopened successfully")
    );
});

export const getOrderInvoiceData = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const version = req.query.version === "original" ? "original" : "auto";
    const isObjectId = mongoose.Types.ObjectId.isValid(id);
    const query = isObjectId ? { _id: id } : { orderId: String(id) };

    const order = await Order.findOne(query)
        .populate("items.productId", "fullName name hsn gst")
        .populate("returnOrderRef", "orderId status items orderAmount")
        .lean();

    if (!order) {
        throw new ApiError(404, "Order not found");
    }

    if (req.user?.role === "user" && String(order.userId?._id || order.userId) !== String(req.user._id)) {
        throw new ApiError(403, "Not authorized to access this invoice");
    }

    // Compute accurate paid & refunded amounts from Payment records (with fallback to order fields)
    const paidPayments = await Payment.find({
        orderRef: order._id,
        status: "Paid",
    }).select("amount refundAmount refundStatus").lean();

    const paidFromPayments = paidPayments.reduce((sum, p) => sum + Number(p.amount || 0), 0);
    const paidAmount = paidFromPayments > 0 ? paidFromPayments : Number(order.amountPaid || 0);
    const refundedFromPayments = paidPayments
        .filter((p) => p.refundStatus !== "Failed")
        .reduce((sum, p) => sum + Number(p.refundAmount || 0), 0);
    const totalRefunded = refundedFromPayments > 0 ? refundedFromPayments : Number(order.refundAmount || 0);

    const returnOrders = Array.isArray(order.returnOrderRef) ? order.returnOrderRef : [];
    const invoiceData = buildOrderInvoiceData(order, paidAmount, {
        version,
        returnOrders,
        refundedAmount: totalRefunded,
    });

    return res.status(200).json(
        new ApiResponse(200, invoiceData, "Order invoice data fetched successfully")
    );
});

export const getOrderProformaData = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { paymentId } = req.query;
    const isObjectId = mongoose.Types.ObjectId.isValid(id);
    const query = isObjectId ? { _id: id } : { orderId: String(id) };

    const order = await Order.findOne(query)
        .populate("items.productId", "fullName name")
        .populate("userId", "name business.businessName business.gstNumber")
        .lean();

    if (!order) {
        throw new ApiError(404, "Order not found");
    }

    if (req.user?.role === "user" && String(order.userId?._id || order.userId) !== String(req.user._id)) {
        throw new ApiError(403, "Not authorized to access this proforma invoice");
    }

    const paidPayments = await Payment.find({
        orderRef: order._id,
        status: "Paid",
    })
        .select("amount method gateway paidAt createdAt status")
        .sort({ paidAt: 1, createdAt: 1 })
        .lean();

    const proformaData = buildProformaInvoiceData(order, paidPayments, paymentId || null);

    return res.status(200).json(
        new ApiResponse(200, proformaData, "Order proforma invoice data fetched successfully")
    );
});

export {
    createPosOrder,
    cancelPosOrder,
    adjustStock,
    createOnlineOrderV2,
    phonepeCallbackV2
};
