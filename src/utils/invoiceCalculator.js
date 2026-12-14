const SELLER_DETAILS = {
    name: "NEW PINNACLE ENTERPRISES",
    addressLine1: "501, 3rd Floor 89-A opp. Isckon temple East of",
    addressLine2: "Kailash, New Delhi 110065",
    contact: "8587901901",
    email: "mobiking507@gmail.com",
    gstin: "07ABAFN2723N1Z6",
    stateCode: "07",
    logoPath: "/logo1.png",
};

const round2 = (n) => Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;

export const numberToWords = (num) => {
    let n = Math.floor(Math.abs(Number(num || 0)));
    if (!n || n === 0) return "Zero";
    const units = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine"];
    const teens = ["Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
    const tens = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];

    let words = "";
    const crore = Math.floor(n / 10000000);
    if (crore > 0) {
        words += numberToWords(crore) + " Crore ";
        n %= 10000000;
    }

    const lakh = Math.floor(n / 100000);
    if (lakh > 0) {
        words += numberToWords(lakh) + " Lakh ";
        n %= 100000;
    }

    const thousand = Math.floor(n / 1000);
    if (thousand > 0) {
        words += numberToWords(thousand) + " Thousand ";
        n %= 1000;
    }

    const hundred = Math.floor(n / 100);
    if (hundred > 0) {
        words += units[hundred] + " Hundred ";
        n %= 100;
    }

    if (n > 0) {
        if (words !== "") words += "and ";
        if (n < 10) words += units[n];
        else if (n < 20) words += teens[n - 10];
        else {
            words += tens[Math.floor(n / 10)];
            if (n % 10 > 0) words += " " + units[n % 10];
        }
    }

    return words.trim();
};

/**
 * Single source of truth for GST Invoice calculation across Admin, Website, and Flutter App.
 *
 * Rules:
 * 1. Per-item discount (`item.discount` per unit, GST-inclusive) is applied BEFORE GST.
 * 2. Order-level discount (`order.discount`, GST-inclusive) is distributed proportionally
 *    across product items ONLY (never on deliveryCharge), BEFORE GST.
 * 3. Delivery charge (`SAC 9967`, 18% GST) is undiscounted.
 * 4. Intra-state (`CGST_SGST`) ONLY when buyer GSTIN first 2 digits === seller stateCode ("07");
 *    inter-state or missing buyer GSTIN defaults to `IGST`.
 * 5. Tax breakdown table is grouped by HSN/SAC + GST rate.
 */
export const buildOrderInvoiceData = (order, overridePaidAmount = null, options = {}) => {
    const version = options?.version === "original" ? "original" : "auto";
    const returnOrders = Array.isArray(options?.returnOrders)
        ? options.returnOrders.filter((ro) => ro && !["Cancelled", "Return Cancelled", "Rejected"].includes(ro.status))
        : [];

    const originalItems = Array.isArray(order?.items) ? order.items : [];
    const originalOrderDiscount = Math.max(0, Number(order?.discount || 0));

    // Compute per-item cumulative returned qty:
    // When returnOrders are present, ALWAYS aggregate from all non-cancelled returnOrders first (authoritative for multi-PR orders),
    // falling back to parent item's returnQuantity only when returnOrders is empty.
    let itemReturnedQtyList;
    if (returnOrders.length > 0) {
        const returnedPool = new Map();
        for (const ro of returnOrders) {
            for (const rItem of (ro.items || [])) {
                const key = `${String(rItem?.productId?._id || rItem?.productId)}__${String(rItem?.variantName || "").trim()}__${Boolean(rItem?.isScratchy)}`;
                returnedPool.set(key, (returnedPool.get(key) || 0) + Math.max(0, Math.floor(Number(rItem?.quantity || 0))));
            }
        }
        itemReturnedQtyList = originalItems.map((item) => {
            const key = `${String(item?.productId?._id || item?.productId)}__${String(item?.variantName || "").trim()}__${Boolean(item?.isScratchy)}`;
            const availFromPool = returnedPool.get(key) || 0;
            if (availFromPool > 0) {
                const take = Math.min(Number(item?.quantity || 0), availFromPool);
                returnedPool.set(key, availFromPool - take);
                return take;
            }
            const directReturned = Math.max(0, Math.floor(Number(item?.returnQuantity || 0)));
            const isCompletedReturn = item?.isReturned || ["Returned", "Partially Returned"].includes(item?.returnStatus);
            return (directReturned > 0 && isCompletedReturn)
                ? Math.min(Number(item?.quantity || 0), directReturned)
                : 0;
        });
    } else {
        itemReturnedQtyList = originalItems.map((item) => {
            const directReturned = Math.max(0, Math.floor(Number(item?.returnQuantity || 0)));
            const isCompletedReturn = item?.isReturned || ["Returned", "Partially Returned"].includes(item?.returnStatus);
            return (directReturned > 0 && isCompletedReturn)
                ? Math.min(Number(item?.quantity || 0), directReturned)
                : 0;
        });
    }

    const totalReturnedUnits = itemReturnedQtyList.reduce((sum, q) => sum + q, 0);
    const hasReturns = totalReturnedUnits > 0 || returnOrders.length > 0;
    const isUpdatedAfterReturn = hasReturns && version !== "original";
    const returnOrderIds = returnOrders.map((ro) => ro.orderId).filter(Boolean);

    // Original net subtotal (after per-item discounts) for proportional global discount scaling
    const originalNetSubtotal = originalItems.reduce((sum, item) => {
        const qty = Number(item?.quantity || 0);
        const unitNet = Math.max(0, Number(item?.price || 0) - Math.max(0, Number(item?.discount || 0)));
        return sum + unitNet * qty;
    }, 0);

    // Build effective items & prorated global discount for updated post-return bill
    let effectiveItems = originalItems;
    let effectiveOrderDiscount = originalOrderDiscount;
    let deliveryNote = "";

    if (isUpdatedAfterReturn) {
        effectiveItems = originalItems
            .map((item, idx) => {
                const returnedQty = itemReturnedQtyList[idx] || 0;
                const remainingQty = Math.max(0, Number(item?.quantity || 0) - returnedQty);
                if (remainingQty <= 0) return null;
                return {
                    ...(typeof item?.toObject === "function" ? item.toObject() : item),
                    quantity: remainingQty,
                };
            })
            .filter(Boolean);

        const remainingNetSubtotal = effectiveItems.reduce((sum, item) => {
            const qty = Number(item?.quantity || 0);
            const unitNet = Math.max(0, Number(item?.price || 0) - Math.max(0, Number(item?.discount || 0)));
            return sum + unitNet * qty;
        }, 0);

        effectiveOrderDiscount = originalNetSubtotal > 0 && originalOrderDiscount > 0
            ? round2((originalOrderDiscount * remainingNetSubtotal) / originalNetSubtotal)
            : 0;

        deliveryNote = `Revised GST bill generated after partial return of ${totalReturnedUnits} unit(s).${returnOrderIds.length > 0 ? ` Return Order(s): ${returnOrderIds.join(", ")}.` : ""}`;
    }

    const invoiceDate = order?.createdAt
        ? new Date(order.createdAt).toLocaleDateString("en-IN", {
            day: "2-digit",
            month: "2-digit",
            year: "numeric",
        })
        : "";

    const buyerGst = String(order?.gst || "").trim();
    const hasBuyerGst = buyerGst.length >= 2 && buyerGst !== "0";
    const isIntraState = hasBuyerGst && buyerGst.slice(0, 2) === SELLER_DETAILS.stateCode;
    const taxMode = isIntraState ? "CGST_SGST" : "IGST";

    const rawItems = effectiveItems;
    const hasItemDiscount = rawItems.some((item) => Number(item?.discount || 0) > 0);
    const orderDiscount = Math.max(0, Number(effectiveOrderDiscount || 0));
    const hasOrderDiscount = orderDiscount > 0;

    // Step 1: Per-item discount (GST-inclusive)
    const itemsAfterItemDiscount = rawItems.map((item) => {
        const qty = Number(item?.quantity || 0);
        const unitPriceInclusive = Number(item?.price || 0);
        const unitItemDiscountInclusive = Math.max(0, Number(item?.discount || 0));
        const unitAfterItemDiscInclusive = Math.max(0, unitPriceInclusive - unitItemDiscountInclusive);
        return {
            item,
            qty,
            unitPriceInclusive,
            unitItemDiscountInclusive,
            unitAfterItemDiscInclusive,
            lineAfterItemDiscInclusive: unitAfterItemDiscInclusive * qty,
        };
    });

    // Step 2: Order-level discount ratio (items only, before deliveryCharge)
    const itemsAfterItemDiscTotal = itemsAfterItemDiscount.reduce(
        (sum, entry) => sum + entry.lineAfterItemDiscInclusive,
        0
    );
    const orderDiscountRatio =
        itemsAfterItemDiscTotal > 0 && orderDiscount > 0
            ? Math.max((itemsAfterItemDiscTotal - orderDiscount) / itemsAfterItemDiscTotal, 0)
            : 1;

    // Step 3: Compute exclusive rates, net taxable value, and GST per item
    const processedItems = itemsAfterItemDiscount.map((entry, idx) => {
        const { item, qty, unitPriceInclusive, unitItemDiscountInclusive, unitAfterItemDiscInclusive } = entry;
        const gstRate = Number(item?.productId?.gst ?? item?.gst ?? 18);
        const divisor = 1 + gstRate / 100;

        const grossUnitExcl = unitPriceInclusive / divisor;
        const grossLineExcl = grossUnitExcl * qty;
        const itemDiscountExcl = (unitItemDiscountInclusive * qty) / divisor;
        const effectiveUnitInclusive = unitAfterItemDiscInclusive * orderDiscountRatio;
        const netUnitExcl = effectiveUnitInclusive / divisor;
        const taxableValue = netUnitExcl * qty;
        const totalLineDiscountExcl = Math.max(0, grossLineExcl - taxableValue);
        const taxAmount = taxableValue * (gstRate / 100);
        const cgstAmount = isIntraState ? taxAmount / 2 : 0;
        const sgstAmount = isIntraState ? taxAmount / 2 : 0;
        const igstAmount = isIntraState ? 0 : taxAmount;

        const baseName = item?.productId?.fullName || item?.productId?.name || item?.name || "Product";
        const variantLabel = String(item?.variantName || "").trim();
        const displayName = variantLabel ? `${baseName} (${variantLabel})` : baseName;

        return {
            sNo: idx + 1,
            name: displayName,
            variantName: variantLabel,
            hsn: item?.productId?.hsn || "85044030",
            quantity: qty,
            gstRate,
            unitPriceExcl: round2(grossUnitExcl),
            grossUnitExcl: round2(grossUnitExcl),
            netUnitExcl: round2(netUnitExcl),
            itemDiscountExcl: round2(itemDiscountExcl),
            totalDiscountExcl: round2(totalLineDiscountExcl),
            itemDiscountPercent: Number(item?.discountPercent || 0),
            taxableValue: round2(taxableValue),
            taxAmount: round2(taxAmount),
            cgstAmount: round2(cgstAmount),
            sgstAmount: round2(sgstAmount),
            igstAmount: round2(igstAmount),
            _rawTaxableValue: taxableValue,
            _rawTaxAmount: taxAmount,
            _rawCgstAmount: cgstAmount,
            _rawSgstAmount: sgstAmount,
            _rawIgstAmount: igstAmount,
            isDelivery: false,
        };
    });

    // Step 4: Delivery Charge (SAC 9967 @ 18%, undiscounted)
    const deliveryCharge = Math.max(0, Number(order?.deliveryCharge || 0));
    const allLines = [...processedItems];
    if (deliveryCharge > 0) {
        const deliveryGstRate = 18;
        const deliveryExclusive = deliveryCharge / (1 + deliveryGstRate / 100);
        const deliveryTax = deliveryExclusive * (deliveryGstRate / 100);
        const deliveryCgst = isIntraState ? deliveryTax / 2 : 0;
        const deliverySgst = isIntraState ? deliveryTax / 2 : 0;
        const deliveryIgst = isIntraState ? 0 : deliveryTax;

        allLines.push({
            sNo: processedItems.length + 1,
            name: "Delivery Charges",
            variantName: "",
            hsn: "9967",
            quantity: 1,
            gstRate: deliveryGstRate,
            unitPriceExcl: round2(deliveryExclusive),
            grossUnitExcl: round2(deliveryExclusive),
            netUnitExcl: round2(deliveryExclusive),
            itemDiscountExcl: 0,
            totalDiscountExcl: 0,
            itemDiscountPercent: 0,
            taxableValue: round2(deliveryExclusive),
            taxAmount: round2(deliveryTax),
            cgstAmount: round2(deliveryCgst),
            sgstAmount: round2(deliverySgst),
            igstAmount: round2(deliveryIgst),
            _rawTaxableValue: deliveryExclusive,
            _rawTaxAmount: deliveryTax,
            _rawCgstAmount: deliveryCgst,
            _rawSgstAmount: deliverySgst,
            _rawIgstAmount: deliveryIgst,
            isDelivery: true,
        });
    }

    // Step 5: Group Tax Table by HSN + GST Rate
    const hsnMap = new Map();
    for (const line of allLines) {
        const key = `${line.hsn}_${line.gstRate}`;
        if (!hsnMap.has(key)) {
            hsnMap.set(key, {
                hsn: line.hsn,
                gstRate: line.gstRate,
                cgstRate: isIntraState ? line.gstRate / 2 : 0,
                sgstRate: isIntraState ? line.gstRate / 2 : 0,
                igstRate: isIntraState ? 0 : line.gstRate,
                _tv: 0,
                _tx: 0,
                _cgst: 0,
                _sgst: 0,
                _igst: 0,
            });
        }
        const entry = hsnMap.get(key);
        entry._tv += line._rawTaxableValue;
        entry._tx += line._rawTaxAmount;
        entry._cgst += line._rawCgstAmount;
        entry._sgst += line._rawSgstAmount;
        entry._igst += line._rawIgstAmount;
    }

    const taxTable = Array.from(hsnMap.values()).map((entry) => {
        const taxableValue = round2(entry._tv);
        const cgstAmount = isIntraState ? round2(entry._cgst) : 0;
        const sgstAmount = isIntraState ? round2(entry._sgst) : 0;
        const igstAmount = isIntraState ? 0 : round2(entry._igst);
        const totalTaxAmount = isIntraState ? round2(cgstAmount + sgstAmount) : igstAmount;
        return {
            hsn: entry.hsn,
            gstRate: entry.gstRate,
            cgstRate: entry.cgstRate,
            sgstRate: entry.sgstRate,
            igstRate: entry.igstRate,
            taxableValue,
            cgstAmount,
            sgstAmount,
            igstAmount,
            totalTaxAmount,
        };
    });

    // Step 6: Totals & Summary (reconciled with rounded HSN tax table rows so CGST + SGST === Total Tax)
    const rawSubTotal = allLines.reduce((sum, l) => sum + l._rawTaxableValue, 0);
    const subTotal = round2(rawSubTotal);
    const totalCgstAmount = isIntraState ? round2(taxTable.reduce((sum, r) => sum + r.cgstAmount, 0)) : 0;
    const totalSgstAmount = isIntraState ? round2(taxTable.reduce((sum, r) => sum + r.sgstAmount, 0)) : 0;
    const totalIgstAmount = isIntraState ? 0 : round2(taxTable.reduce((sum, r) => sum + r.igstAmount, 0));
    const totalTaxAmount = isIntraState ? round2(totalCgstAmount + totalSgstAmount) : totalIgstAmount;
    const rawTotal = subTotal + totalTaxAmount;
    const totalAmount = Math.round(rawTotal);
    const roundOff = round2(totalAmount - rawTotal);

    const grossPaidAmount = round2(
        overridePaidAmount !== null && overridePaidAmount !== undefined
            ? Number(overridePaidAmount)
            : Number(order?.amountPaid ?? order?.paidAmount ?? 0)
    );
    const totalRefunded = round2(Math.max(0, Number(options?.refundedAmount ?? order?.refundAmount ?? 0)));
    const netPaidAmount = round2(Math.max(0, grossPaidAmount - totalRefunded));

    // Updated Bill shows Net Paid (totalPaid - totalRefunded) + Refundable (if excess paid not yet refunded);
    // Original Bill shows Original Paid + Refunded (only when totalRefunded > 0).
    const paidAmount = isUpdatedAfterReturn ? netPaidAmount : grossPaidAmount;
    const refundableAmount = isUpdatedAfterReturn ? round2(Math.max(0, netPaidAmount - totalAmount)) : 0;
    const refundedAmount = !isUpdatedAfterReturn ? totalRefunded : 0;
    const balanceAmount = round2(Math.max(0, totalAmount - paidAmount));
    const totalQty = processedItems.reduce((sum, item) => sum + item.quantity, 0);
    const totalDiscountExcl = round2(processedItems.reduce((sum, item) => sum + item.totalDiscountExcl, 0));

    // Strip internal _raw fields from items
    const items = allLines.map(({ _rawTaxableValue, _rawTaxAmount, _rawCgstAmount, _rawSgstAmount, _rawIgstAmount, ...clean }) => clean);

    return {
        invoiceNo: `GST-${order?.orderId || ""}`,
        orderId: order?.orderId || "",
        orderMongoId: order?._id ? String(order._id) : "",
        invoiceDate,
        createdAt: order?.createdAt || null,
        seller: SELLER_DETAILS,
        buyer: {
            name: order?.name || "",
            address: order?.address || "",
            phoneNo: order?.phoneNo || "",
            gst: hasBuyerGst ? buyerGst : "",
            state: order?.state || "",
        },
        taxMode,
        isIntraState,
        hasItemDiscount,
        hasOrderDiscount,
        hasAnyDiscount: hasItemDiscount || hasOrderDiscount,
        hasReturns,
        isUpdatedAfterReturn,
        billVersion: isUpdatedAfterReturn ? "updated" : "original",
        deliveryNote,
        returnedSummary: hasReturns
            ? {
                totalReturnedUnits,
                returnOrderIds,
            }
            : null,
        items,
        taxTable,
        summary: {
            totalQty,
            subTotal,
            totalTaxAmount,
            totalCgstAmount,
            totalSgstAmount,
            totalIgstAmount,
            orderDiscount: round2(orderDiscount),
            totalDiscountExcl,
            deliveryCharge: round2(deliveryCharge),
            roundOff,
            totalAmount,
            grossPaidAmount,
            paidAmount,
            refundedAmount,
            refundableAmount,
            balanceAmount,
            amountInWords: `Rupees ${numberToWords(totalAmount)} Only`,
        },
    };
};

const formatDateDDMMYYYY = (dateVal) => {
    if (!dateVal) return "";
    const d = new Date(dateVal);
    if (Number.isNaN(d.getTime())) return "";
    const dd = String(d.getDate()).padStart(2, "0");
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const yyyy = d.getFullYear();
    return `${dd}-${mm}-${yyyy}`;
};

/**
 * Single source of truth for Proforma Invoice (Payment Milestone Receipt) across
 * Admin, Website, and Flutter App.
 *
 * - Displays GST-inclusive item prices (net of per-item discount), Box Dimensions (B/H/L),
 *   Sub-Total, Delivery Charge, Grand Total, Order Discount, Net Total, and
 *   cumulative paid Payment Milestones up to `targetPaymentId` (if provided).
 */
export const buildProformaInvoiceData = (order, paidPayments = [], targetPaymentId = null) => {
    // 1. Sort paid payments chronologically and slice up to targetPaymentId if specified
    const sortedPaid = [...(paidPayments || [])]
        .filter((p) => !p.status || p.status === "Paid")
        .sort((a, b) => new Date(a.paidAt || a.createdAt || 0) - new Date(b.paidAt || b.createdAt || 0));

    let includedPayments = sortedPaid;
    let targetPayment = null;
    if (targetPaymentId) {
        const idx = sortedPaid.findIndex((p) => String(p._id) === String(targetPaymentId));
        if (idx !== -1) {
            targetPayment = sortedPaid[idx];
            includedPayments = sortedPaid.slice(0, idx + 1);
        }
    }

    const payments = includedPayments.map((p, idx) => ({
        sNo: idx + 1,
        paymentId: p._id ? String(p._id) : "",
        date: formatDateDDMMYYYY(p.paidAt || p.createdAt),
        mode: p.gateway
            ? `${p.method || "Online"} (${String(p.gateway).toUpperCase()})`
            : (p.method || "Online"),
        amount: round2(p.amount || 0),
    }));

    // 2. Items (GST-inclusive display, net of per-item discount)
    const rawItems = Array.isArray(order?.items) ? order.items : [];
    const items = rawItems.map((item, idx) => {
        const qty = Number(item?.quantity || 0);
        const netUnitPrice = Math.max(0, Number(item?.price || 0) - Math.max(0, Number(item?.discount || 0)));
        const lineTotal = round2(netUnitPrice * qty);

        return {
            sNo: idx + 1,
            description: item?.productId?.fullName || item?.productId?.name || item?.name || "Product",
            colour: item?.variantName || "",
            quantity: qty,
            price: round2(netUnitPrice),
            total: lineTotal,
        };
    });

    // 3. Summary totals (aligned with Order: netTotal = max(0, subTotal - discount) + deliveryCharge)
    const subTotal = round2(items.reduce((sum, item) => sum + item.total, 0));
    const deliveryCharge = round2(Math.max(0, Number(order?.deliveryCharge || 0)));
    const grandTotal = round2(subTotal + deliveryCharge);
    const discount = round2(Math.max(0, Number(order?.discount || 0)));
    const netTotal = round2(Math.max(0, subTotal - discount) + deliveryCharge);
    const totalPaid = round2(payments.reduce((sum, p) => sum + p.amount, 0));
    const remainingBalance = round2(Math.max(0, netTotal - totalPaid));

    // 4. Buyer / Shipping details
    const buyerGst = String(order?.gst || order?.userId?.business?.gstNumber || "").trim();
    const hasBuyerGst = buyerGst.length >= 2 && buyerGst !== "0";
    const companyName = order?.userId?.business?.businessName || "";
    const city = order?.city || "";
    const state = order?.state || "";
    const pin = order?.pincode || "";
    const fullAddress = [order?.address, order?.address2, city, state, pin].filter(Boolean).join(", ");
    const cityStateZip = [city, state, pin].filter(Boolean).join(", ");

    const docDate = formatDateDDMMYYYY(
        targetPayment?.paidAt || targetPayment?.createdAt || order?.createdAt
    );

    return {
        orderId: order?.orderId || "",
        orderMongoId: order?._id ? String(order._id) : "",
        seller: {
            ...SELLER_DETAILS,
            addressLine1: "Office No. 501, 89-A, 3rd Floor (Above Golden Fiesta),",
            addressLine2: "Opp. Iskcon Temple, East of Kailash, New Delhi 110065",
            brand: "OPEN BOX B2B",
            title: "PROFORMA INVOICE",
        },
        meta: {
            orderNoShipping: order?.courierName
                ? `${order?.orderId || ""} - ${order.courierName}`
                : String(order?.orderId || ""),
            billNo: `${order?.orderId || ""}/Mobi/B2B`,
            date: docDate,
        },
        billTo: {
            name: order?.name || "",
            companyName,
            gstin: hasBuyerGst ? buyerGst : "N/A",
            address: fullAddress,
            cityStateZip,
            pin,
            phone: order?.phoneNo || "",
        },
        shippingDetails: {
            name: order?.name || "",
            address: fullAddress,
            city,
            state,
            pin,
            phone: order?.phoneNo || "",
            email: order?.email || "N/A",
        },
        items,
        boxDimensions: {
            b: Number(order?.breadth || 0),
            h: Number(order?.height || 0),
            l: Number(order?.length || 0),
        },
        summary: {
            subTotal,
            deliveryCharge,
            grandTotal,
            discount,
            netTotal,
            totalPaid,
            remainingBalance,
        },
        payments,
        footer: "OPEN BOX B2B | India's Trusted B2B Partner",
    };
};
