libdrm on FreeBSD reports every DRM node as a PCI device and asks
hw.dri.N.busid (drm-kmod's sysctl) for its bus, so drmGetDevice2,
drmGetDevices2 and drmGetDeviceFromDevId drop a node with no PCI bus
behind it, such as kwgpu's /dev/dri/renderD128 (PLAN.md section 3.13,
part G). With this patch a node whose bus id is missing or not "pci:"
is a platform device named by its bus id or, without one, by its device
name, with an empty compatible list. Applied with -p0 in the source
directory, after the port's own patches (scripts/mklibdrm.sh).

--- xf86drm.c.orig
+++ xf86drm.c
@@ -3618,6 +3618,11 @@
 }
 #endif
 
+#ifdef __FreeBSD__
+static int get_sysctl_busid(int maj, int min, char *sysctl_val,
+                            size_t sysctl_len);
+#endif
+
 static int drmParseSubsystemType(int maj, int min)
 {
 #ifdef __linux__
@@ -3639,7 +3644,20 @@
             return DRM_BUS_VIRTIO;
      }
     return subsystem_type;
-#elif defined(__OpenBSD__) || defined(__DragonFly__) || defined(__FreeBSD__)
+#elif defined(__FreeBSD__)
+    char busid[256];
+
+    /*
+     * drm-kmod names a PCI device's bus in hw.dri.N.busid. A node with no
+     * such sysctl, or a bus id that is not "pci:", is not on PCI (a
+     * virtual device such as a virtio-gpu render node with no PCI bus
+     * behind it): report it as a platform device.
+     */
+    if (get_sysctl_busid(maj, min, busid, sizeof(busid)) == 0 &&
+        strncmp(busid, "pci:", 4) == 0)
+        return DRM_BUS_PCI;
+    return DRM_BUS_PLATFORM;
+#elif defined(__OpenBSD__) || defined(__DragonFly__)
     return DRM_BUS_PCI;
 #else
 #warning "Missing implementation of drmParseSubsystemType"
@@ -3666,14 +3684,15 @@
 #endif
 
 #ifdef __FreeBSD__
-static int get_sysctl_pci_bus_info(int maj, int min, drmPciBusInfoPtr info)
+/* The node's bus id from drm-kmod's hw.dri.N.busid sysctl. */
+static int get_sysctl_busid(int maj, int min, char *sysctl_val,
+                            size_t sysctl_len)
 {
     char dname[SPECNAMELEN];
     char sysctl_name[16];
-    char sysctl_val[256];
-    size_t sysctl_len;
-    int id, type, nelem;
-    unsigned int rdev, majmin, domain, bus, dev, func;
+    size_t len;
+    int id, type;
+    unsigned int rdev, majmin;
 
     rdev = makedev(maj, min);
     if (!devname_r(rdev, S_IFCHR, dname, sizeof(dname)))
@@ -3704,8 +3723,22 @@
 
     if (snprintf(sysctl_name, sizeof(sysctl_name), "hw.dri.%d.busid", id) <= 0)
       return -EINVAL;
-    sysctl_len = sizeof(sysctl_val);
-    if (sysctlbyname(sysctl_name, sysctl_val, &sysctl_len, NULL, 0))
+    if (sysctl_len == 0)
+      return -EINVAL;
+    len = sysctl_len - 1;
+    if (sysctlbyname(sysctl_name, sysctl_val, &len, NULL, 0))
+      return -EINVAL;
+    sysctl_val[len] = '\0';
+    return 0;
+}
+
+static int get_sysctl_pci_bus_info(int maj, int min, drmPciBusInfoPtr info)
+{
+    char sysctl_val[256];
+    int nelem;
+    unsigned int domain, bus, dev, func;
+
+    if (get_sysctl_busid(maj, min, sysctl_val, sizeof(sysctl_val)))
       return -EINVAL;
 
     #define bus_fmt "pci:%04x:%02x:%02x.%u"
@@ -4319,6 +4352,16 @@
     free(name);
 
     return 0;
+#elif defined(__FreeBSD__)
+    /* The bus id, else the node's name: zeroed, as drmDevicesEqual
+     * compares the whole field. */
+    memset(fullname, 0, DRM_PLATFORM_DEVICE_NAME_LEN);
+    if (get_sysctl_busid(maj, min, fullname, DRM_PLATFORM_DEVICE_NAME_LEN)) {
+        memset(fullname, 0, DRM_PLATFORM_DEVICE_NAME_LEN);
+        devname_r(makedev(maj, min), S_IFCHR, fullname,
+                  DRM_PLATFORM_DEVICE_NAME_LEN - 1);
+    }
+    return 0;
 #else
 #warning "Missing implementation of drmParseOFBusInfo"
     return -EINVAL;
@@ -4379,6 +4422,9 @@
 
     free(*compatible);
     return err;
+#elif defined(__FreeBSD__)
+    *compatible = calloc(1, sizeof(char *));
+    return *compatible ? 0 : -ENOMEM;
 #else
 #warning "Missing implementation of drmParseOFDeviceInfo"
     return -EINVAL;
