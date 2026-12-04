--- src/xstate/mod.rs.orig
+++ src/xstate/mod.rs
@@ -113,6 +113,42 @@
     max_req_bytes: usize,
 }
 
+// An Xwayland run with -terminate exits once every X client left has set
+// XFixes' client disconnect mode to terminate (as mutter does for its own):
+// without it, our connection would keep Xwayland running after the last
+// real client. The xcb crate has XFixes 5 only, so the request is
+// libxcb-xfixes'.
+#[repr(C)]
+struct XcbVoidCookie {
+    sequence: std::ffi::c_uint,
+}
+
+#[link(name = "xcb-xfixes")]
+unsafe extern "C" {
+    fn xcb_xfixes_set_client_disconnect_mode_checked(
+        c: *mut xcb::ffi::xcb_connection_t,
+        disconnect_mode: u32,
+    ) -> XcbVoidCookie;
+}
+
+fn set_disconnect_terminate(connection: &xcb::Connection) {
+    const XCB_XFIXES_CLIENT_DISCONNECT_FLAGS_TERMINATE: u32 = 1;
+    // SAFETY: the connection is open for as long as the borrow, and a
+    // checked void request's sequence makes a VoidCookieChecked.
+    let res = unsafe {
+        let cookie = xcb_xfixes_set_client_disconnect_mode_checked(
+            connection.get_raw_conn(),
+            XCB_XFIXES_CLIENT_DISCONNECT_FLAGS_TERMINATE,
+        );
+        connection.check_request(<xcb::VoidCookieChecked as xcb::Cookie>::from_sequence(
+            cookie.sequence as u64,
+        ))
+    };
+    if let Err(e) = res {
+        warn!("xfixes SetClientDisconnectMode: {e:?}");
+    }
+}
+
 impl XState {
     pub fn new(fd: BorrowedFd) -> Self {
         let connection = Rc::new(
@@ -163,10 +199,10 @@
             })
             .unwrap();
 
-        // negotiate xfixes version
+        // negotiate xfixes version: 6 for SetClientDisconnectMode
         let reply = connection
             .wait_for_reply(connection.send_request(&xcb::xfixes::QueryVersion {
-                client_major_version: 1,
+                client_major_version: 6,
                 client_minor_version: 0,
             }))
             .unwrap();
@@ -175,6 +211,9 @@
             reply.major_version(),
             reply.minor_version()
         );
+        if reply.major_version() >= 6 {
+            set_disconnect_terminate(&connection);
+        }
         use xcb::xfixes::SelectionEventMask;
         connection
             .send_and_check_request(&xcb::xfixes::SelectSelectionInput {
