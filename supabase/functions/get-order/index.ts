import { createClient } from 'npm:@supabase/supabase-js@2.42.0';

Deno.serve(async (req) => {
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-store-id',
    'Access-Control-Max-Age': '86400',
    'Content-Type': 'application/json'
  };

  if (req.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: corsHeaders
    });
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: {
      persistSession: false
    }
  });

  try {
    const url = new URL(req.url);
    const method = req.method;
    const store_id = req.headers.get('x-store-id');
    const isAdminMode = url.searchParams.get('adminMode') === 'true';

    if (!store_id && !isAdminMode) {
      return new Response(JSON.stringify({
        error: "Missing x-store-id header"
      }), {
        status: 400,
        headers: corsHeaders
      });
    }

    // ===== POST: الرد على الطلب =====
    if (method === 'POST') {
      const body = await req.json();
      const { order_id, response_type } = body;

      if (!order_id || !response_type) {
        return new Response(JSON.stringify({
          error: "Missing order_id or response_type"
        }), {
          status: 400,
          headers: corsHeaders
        });
      }

      const { data: order, error: orderError } = await supabase
        .from("orders")
        .select("*")
        .eq("id", order_id)
        .maybeSingle();

      if (orderError || !order) {
        return new Response(JSON.stringify({
          error: "Order not found"
        }), {
          status: 404,
          headers: corsHeaders
        });
      }

      if (!order.assigned_store_id) {
        return new Response(JSON.stringify({
          error: "assigned_store_id is missing for this order"
        }), {
          status: 400,
          headers: corsHeaders
        });
      }

      if (order.assigned_store_id !== store_id && !isAdminMode) {
        return new Response(JSON.stringify({
          error: "Order not assigned to your store"
        }), {
          status: 403,
          headers: corsHeaders
        });
      }

      if (response_type === "available") {
        const { error: insertError } = await supabase
          .from("store_order_responses")
          .insert({
            order_id,
            store_id,
            status: "available"
          });

        if (insertError) {
          return new Response(JSON.stringify({
            error: insertError.message
          }), {
            status: 500,
            headers: corsHeaders
          });
        }

        return new Response(JSON.stringify({
          success: true,
          message: "Marked as available"
        }), {
          status: 200,
          headers: corsHeaders
        });
      } else if (response_type === "unavailable") {
        const { error: updateError } = await supabase
          .from("store_order_responses")
          .upsert({
            order_id,
            store_id,
            status: "unavailable"
          });

        if (updateError) {
          return new Response(JSON.stringify({
            error: updateError.message
          }), {
            status: 500,
            headers: corsHeaders
          });
        }

        return new Response(JSON.stringify({
          success: true,
          message: "Marked as unavailable"
        }), {
          status: 200,
          headers: corsHeaders
        });
      }

      return new Response(JSON.stringify({
        error: "Invalid response_type"
      }), {
        status: 400,
        headers: corsHeaders
      });
    }

    // ===== GET: جلب تفاصيل الطلب =====
    if (method === 'GET') {
      const orderId = url.searchParams.get('orderId');

      if (!orderId) {
        return new Response(JSON.stringify({
          error: 'Missing orderId in query'
        }), {
          status: 400,
          headers: corsHeaders
        });
      }

      const { data: order, error: orderError } = await supabase
        .from('orders')
        .select(`*, store_info:assigned_store_id(name)`)
        .eq('id', orderId)
        .maybeSingle();

      if (orderError || !order) {
        return new Response(JSON.stringify({
          error: 'Order not found'
        }), {
          status: 404,
          headers: corsHeaders
        });
      }

      // تحديد اسم المتجر
      let storeName = order.store_info?.name || order.main_store_name || 'متجر غير محدد';
      if (!order.store_info?.name) {
        const { data: firstItem } = await supabase
          .from('order_items')
          .select('main_store_name')
          .eq('order_id', orderId)
          .limit(1)
          .maybeSingle();
        
        if (firstItem?.main_store_name) {
          storeName = firstItem.main_store_name;
        }
      }

      // التحقق من توافر الطلب للمستخدم
      let isAvailableConfirmed = false;
      if (!isAdminMode) {
        const { data: response } = await supabase
          .from("store_order_responses")
          .select("status")
          .eq("order_id", orderId)
          .eq("store_id", store_id)
          .maybeSingle();
        
        isAvailableConfirmed = response?.status === "available";
      } else {
        isAvailableConfirmed = true;
      }

      // جلب عناصر الطلب مع اسم المنتج الصحيح
      const { data: items, error: itemsError } = await supabase
        .from('order_items')
        .select(`
          quantity, price, discounted_price, product_id, product_name, main_store_name,
          products:product_id (name)
        `)
        .eq('order_id', orderId);

      if (itemsError) {
        return new Response(JSON.stringify({
          error: 'Error fetching order items'
        }), {
          status: 500,
          headers: corsHeaders
        });
      }

      // ✅ إرجاع كل منتج منفصل بدون دمج - مثل لوحة تحكم المدير
      const separateItems = items.map((item, index) => ({
        ...item,
        product_name: item.product_name?.trim() || item.products?.name?.trim() || `منتج رقم ${index + 1}`
      }));

      console.log('✅ Edge Function - منتجات منفصلة بدون دمج:', {
        total_items: separateItems.length,
        items_preview: separateItems.map(item => ({
          product_name: item.product_name,
          quantity: item.quantity,
          price: item.price
        }))
      });

      // إخفاء بيانات العميل إذا لم يتم التأكيد
      const sanitizedOrder = {
        ...order,
        customer_name: isAvailableConfirmed ? order.customer_name : null,
        customer_phone: isAvailableConfirmed ? order.customer_phone : null,
        customer_address: isAvailableConfirmed ? order.customer_address : null,
        customer_notes: isAvailableConfirmed ? order.customer_notes : null,
        store_name: storeName
      };

      return new Response(JSON.stringify({
        success: true,
        order: sanitizedOrder,
        order_items: separateItems // ✅ إرجاع المنتجات منفصلة
      }), {
        status: 200,
        headers: corsHeaders
      });
    }

    return new Response(JSON.stringify({
      error: 'Unsupported request method'
    }), {
      status: 405,
      headers: corsHeaders
    });

  } catch (error) {
    return new Response(JSON.stringify({
      error: error.message || 'Internal Server Error'
    }), {
      status: 500,
      headers: corsHeaders
    });
  }
});
