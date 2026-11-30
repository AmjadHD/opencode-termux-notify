import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.OutputStreamWriter;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.HashMap;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;

/**
 * Post an Android notification as com.termux with an activity content intent.
 *
 * This is needed because Termux:API notifications use a service content intent,
 * and Android blocks the resulting background activity start. A notification
 * content intent is allowlisted by the notification manager and can foreground
 * TermuxActivity just like Termux's own persistent notification.
 */
public final class TermuxNotify {
    private static final String PKG = "com.termux";
    private static final String ACTIVITY = "com.termux.app.TermuxActivity";
    private static final String SERVICE = "com.termux.app.TermuxService";
    private static final String HOME = homeDir();
    private static final String DEFAULT_DATA_DIR = env("OPENCODE_TERMUX_NOTIFY_DATA",
            HOME + "/.local/share/opencode");
    private static final String DEFAULT_QUEUE_DIR = env("OPENCODE_TERMUX_NOTIFY_QUEUE_DIR",
            DEFAULT_DATA_DIR + "/notify-queue");
    private static final String DEFAULT_DISMISSED_DIR = env("OPENCODE_TERMUX_NOTIFY_DISMISSED_DIR",
            DEFAULT_DATA_DIR + "/notify-dismissed");

    private static String env(String name, String fallback) {
        String value = System.getenv(name);
        return value == null || value.isEmpty() ? fallback : value;
    }

    private static String homeDir() {
        String home = System.getenv("HOME");
        return home == null || home.isEmpty() ? "/data/data/com.termux/files/home" : home;
    }

    private static final int FLAG_IMMUTABLE = 0x04000000;
    private static final int FLAG_UPDATE_CURRENT = 0x08000000;
    private static final int FLAG_ACTIVITY_NEW_TASK = 0x10000000;
    private static final int FLAG_ACTIVITY_SINGLE_TOP = 0x20000000;

    private static void setField(Object target, Class<?> cls, String name, Object value) throws Exception {
        for (Class<?> c = cls; c != null; c = c.getSuperclass()) {
            try {
                Field f = c.getDeclaredField(name);
                f.setAccessible(true);
                f.set(target, value);
                return;
            } catch (NoSuchFieldException ignored) {
            }
        }
        throw new NoSuchFieldException(name);
    }

    private static Object newIntent(String pkg, String cls) throws Exception {
        Class<?> intentClass = Class.forName("android.content.Intent");
        Object intent = intentClass.getConstructor().newInstance();
        intentClass.getMethod("setClassName", String.class, String.class).invoke(intent, pkg, cls);
        return intent;
    }

    private static Object setupContext() throws Exception {
        Class<?> looperClass = Class.forName("android.os.Looper");
        try {
            looperClass.getMethod("prepareMainLooper").invoke(null);
        } catch (Throwable ignored) {
            looperClass.getMethod("prepare").invoke(null);
        }

        Class<?> atClass = Class.forName("android.app.ActivityThread");
        Object at = atClass.getMethod("systemMain").invoke(null);
        Class<?> contextClass = Class.forName("android.content.Context");
        Object context = atClass.getMethod("getSystemContext").invoke(at);

        Class<?> compatInfoClass = Class.forName("android.content.res.CompatibilityInfo");
        Object loadedApk = atClass.getMethod("getPackageInfo", String.class, compatInfoClass, int.class)
                .invoke(at, PKG, null, 0);
        if (loadedApk == null) throw new IllegalStateException("no loaded apk for " + PKG);

        setField(context, context.getClass(), "mPackageInfo", loadedApk);
        setField(context, context.getClass(), "mBasePackageName", PKG);
        setField(context, context.getClass(), "mOpPackageName", PKG);

        int uid = ((Integer) Class.forName("android.os.Process").getMethod("myUid").invoke(null)).intValue();
        Class<?> attributionSourceClass = Class.forName("android.content.AttributionSource");
        Object attributionSource = attributionSourceClass
                .getConstructor(int.class, String.class, String.class)
                .newInstance(uid, PKG, null);
        setField(context, context.getClass(), "mAttributionSource", attributionSource);

        // app_process has no app compatibility callbacks; report every compatibility change as
        // disabled so PendingIntent target-SDK checks do not reject our lookups.
        Class<?> compatClass = Class.forName("android.compat.Compatibility");
        Class<?> delegateClass = Class.forName("android.compat.Compatibility$BehaviorChangeDelegate");
        Object delegate = java.lang.reflect.Proxy.newProxyInstance(
                delegateClass.getClassLoader(), new Class<?>[]{delegateClass},
                new java.lang.reflect.InvocationHandler() {
                    @Override
                    public Object invoke(Object proxy, Method method, Object[] args) {
                        if (method.getName().equals("isChangeEnabled")) return Boolean.FALSE;
                        return null;
                    }
                });
        setField(null, compatClass, "sCallbacks", delegate);

        // Notification construction consults DeviceConfig feature flags. app_process has no
        // registered application thread, so the Settings provider call fails with a
        // SecurityException. Disabling the provider fast paths makes Settings.Config return an
        // empty map, which means the feature-flag defaults are used.
        Class<?> settingsConfigClass = Class.forName("android.provider.Settings$Config");
        Field nvcField = settingsConfigClass.getDeclaredField("sNameValueCache");
        nvcField.setAccessible(true);
        Object nameValueCache = nvcField.get(null);
        setField(nameValueCache, nameValueCache.getClass(), "mCallListCommand", null);
        setField(nameValueCache, nameValueCache.getClass(), "mCallGetCommand", null);

        return context;
    }

    private static Object notificationManager(Object context) throws Exception {
        Class<?> contextClass = Class.forName("android.content.Context");
        return contextClass.getMethod("getSystemService", String.class)
                .invoke(context, contextClass.getField("NOTIFICATION_SERVICE").get(null));
    }

    private static void cancelId(Object context, int id) throws Exception {
        Class<?> nmClass = Class.forName("android.app.NotificationManager");
        nmClass.getMethod("cancel", int.class).invoke(notificationManager(context), id);
    }

    private static void clearQueueState(int id) {
        File queueDir = new File(DEFAULT_QUEUE_DIR);
        String[] names = queueDir.list();
        if (names != null) {
            String queue = id + ".queue";
            String processing = queue + ".processing-";
            for (String name : names) {
                if (name.equals(queue) || name.startsWith(processing)
                        || name.equals(id + ".inactive") || name.equals(id + ".navigated")) {
                    new File(queueDir, name).delete();
                }
            }
        }
        new File(DEFAULT_DISMISSED_DIR, String.valueOf(id)).delete();
    }

    private static void cancelEvent(Object context, int id) throws Exception {
        cancelId(context, id);
        clearQueueState(id);
    }

    private static int notificationId(String text) {
        int hash = 0;
        for (int i = 0; i < text.length(); i++) hash = 31 * hash + text.charAt(i);
        int id = hash & 0x7fffffff;
        return id == 0 ? 1 : id;
    }

    private static String shQuote(String value) {
        return "'" + value.replace("'", "'\\''") + "'";
    }

    private static String option(Map<String, String> options, String name, String fallback) {
        String value = options.get(name);
        return value == null ? fallback : value;
    }

    private static void ensureDir(String path) {
        File dir = new File(path);
        if (!dir.exists()) dir.mkdirs();
    }

    private static Object contentPendingIntent(Object context, int id) throws Exception {
        Class<?> contextClass = Class.forName("android.content.Context");
        Class<?> intentClass = Class.forName("android.content.Intent");
        Object intent = newIntent(PKG, ACTIVITY);
        intentClass.getMethod("addFlags", int.class)
                .invoke(intent, FLAG_ACTIVITY_NEW_TASK | FLAG_ACTIVITY_SINGLE_TOP);
        Class<?> piClass = Class.forName("android.app.PendingIntent");
        return piClass.getMethod("getActivity", contextClass, int.class, intentClass, int.class)
                .invoke(null, context, id, intent, FLAG_IMMUTABLE | FLAG_UPDATE_CURRENT);
    }

    private static Object deletePendingIntent(Object context, int id, String marker) throws Exception {
        Class<?> contextClass = Class.forName("android.content.Context");
        Class<?> intentClass = Class.forName("android.content.Intent");
        Object intent = newIntent(PKG, SERVICE);
        intentClass.getMethod("setAction", String.class)
                .invoke(intent, "com.termux.service_execute");
        Class<?> uriClass = Class.forName("android.net.Uri");
        Object uri = uriClass.getMethod("parse", String.class)
                .invoke(null, "file:///data/data/com.termux/files/usr/bin/sh");
        intentClass.getMethod("setData", uriClass).invoke(intent, uri);

        String command = "mkdir -p " + shQuote(new File(marker).getParent())
                + " && date +%s > " + shQuote(marker);
        intentClass.getMethod("putExtra", String.class, String[].class)
                .invoke(intent, "com.termux.execute.arguments", new String[]{"-c", command});
        intentClass.getMethod("putExtra", String.class, String.class)
                .invoke(intent, "com.termux.execute.runner", "app-shell");
        intentClass.getMethod("putExtra", String.class, boolean.class)
                .invoke(intent, "com.termux.execute.background", true);
        intentClass.getMethod("putExtra", String.class, String.class)
                .invoke(intent, "com.termux.execute.session_action", "3");

        Class<?> piClass = Class.forName("android.app.PendingIntent");
        return piClass.getMethod("getService", contextClass, int.class, intentClass, int.class)
                .invoke(null, context, id, intent, FLAG_IMMUTABLE | FLAG_UPDATE_CURRENT);
    }

    private static void createChannel(Object context, String priority, boolean sound) throws Exception {
        int importance = 3;
        if ("high".equals(priority) || "max".equals(priority)) importance = 4;
        else if ("low".equals(priority)) importance = 2;
        else if ("min".equals(priority)) importance = 1;

        String channelId = "opencode-" + importance + (sound ? "-sound" : "-silent");
        Class<?> channelClass = Class.forName("android.app.NotificationChannel");
        Object channel = channelClass.getConstructor(String.class, CharSequence.class, int.class)
                .newInstance(channelId, "OpenCode notifications", importance);
        channelClass.getMethod("setDescription", String.class)
                .invoke(channel, "OpenCode agent events");
        channelClass.getMethod("setShowBadge", boolean.class).invoke(channel, true);
        if (sound) {
            channelClass.getMethod("enableVibration", boolean.class).invoke(channel, true);
            channelClass.getMethod("setVibrationPattern", long[].class)
                    .invoke(channel, new long[]{0, 250, 150, 250});
        } else {
            Class<?> uriClass = Class.forName("android.net.Uri");
            Class<?> attrsClass = Class.forName("android.media.AudioAttributes");
            channelClass.getMethod("setSound", uriClass, attrsClass).invoke(channel, null, null);
            channelClass.getMethod("enableVibration", boolean.class).invoke(channel, false);
        }

        Class<?> nmClass = Class.forName("android.app.NotificationManager");
        nmClass.getMethod("createNotificationChannel", channelClass)
                .invoke(notificationManager(context), channel);
    }

    private static Object buildNotification(
            Object context, String title, String content, String priority,
            boolean sound, Object contentPi, Object deletePi) throws Exception {
        int importance = 3;
        if ("high".equals(priority) || "max".equals(priority)) importance = 4;
        else if ("low".equals(priority)) importance = 2;
        else if ("min".equals(priority)) importance = 1;
        String channelId = "opencode-" + importance + (sound ? "-sound" : "-silent");

        Class<?> contextClass = Class.forName("android.content.Context");
        Class<?> piClass = Class.forName("android.app.PendingIntent");
        Class<?> builderClass = Class.forName("android.app.Notification$Builder");
        Object builder = builderClass.getConstructor(contextClass, String.class)
                .newInstance(context, channelId);

        int icon = Class.forName("android.R$drawable").getField("ic_dialog_info").getInt(null);
        builderClass.getMethod("setSmallIcon", int.class).invoke(builder, icon);
        builderClass.getMethod("setContentTitle", CharSequence.class).invoke(builder, title);
        builderClass.getMethod("setContentText", CharSequence.class).invoke(builder, content);
        builderClass.getMethod("setContentIntent", piClass).invoke(builder, contentPi);
        if (deletePi != null) {
            builderClass.getMethod("setDeleteIntent", piClass).invoke(builder, deletePi);
        }
        builderClass.getMethod("setAutoCancel", boolean.class).invoke(builder, true);
        builderClass.getMethod("setOnlyAlertOnce", boolean.class).invoke(builder, true);
        builderClass.getMethod("setWhen", long.class).invoke(builder, System.currentTimeMillis());
        builderClass.getMethod("setShowWhen", boolean.class).invoke(builder, true);
        builderClass.getMethod("setCategory", String.class).invoke(builder, "msg");

        int priorityValue = 0;
        if ("high".equals(priority) || "max".equals(priority)) priorityValue = 2;
        else if ("low".equals(priority)) priorityValue = -1;
        else if ("min".equals(priority)) priorityValue = -2;
        builderClass.getMethod("setPriority", int.class).invoke(builder, priorityValue);

        try {
            Class<?> styleClass = Class.forName("android.app.Notification$BigTextStyle");
            Object style = styleClass.getConstructor().newInstance();
            styleClass.getMethod("bigText", CharSequence.class).invoke(style, content);
            builderClass.getMethod("setStyle", Class.forName("android.app.Notification$Style"))
                    .invoke(builder, style);
        } catch (Throwable ignored) {
        }

        return builderClass.getMethod("build").invoke(builder);
    }

    private static void writeQueue(String queueDir, int id, String session, String eventId, String instance) {
        if (session == null || session.isEmpty()) return;
        try {
            ensureDir(queueDir);
            File file = new File(queueDir, id + ".queue");
            try (FileOutputStream out = new FileOutputStream(file);
                 OutputStreamWriter writer = new OutputStreamWriter(out, "UTF-8")) {
                writer.write(session + "\n" + eventId + "\n" + System.currentTimeMillis() + "\n"
                        + instance + "\n");
            }
        } catch (Throwable t) {
            System.out.println("queue write failed: " + t);
        }
    }

    private static boolean isActive(Object context, int id) throws Exception {
        Class<?> nmClass = Class.forName("android.app.NotificationManager");
        Object active = nmClass.getMethod("getActiveNotifications").invoke(notificationManager(context));
        int length = java.lang.reflect.Array.getLength(active);
        for (int i = 0; i < length; i++) {
            Object sbn = java.lang.reflect.Array.get(active, i);
            Object value = sbn.getClass().getMethod("getId").invoke(sbn);
            if (value instanceof Integer && ((Integer) value).intValue() == id) return true;
        }
        return false;
    }

    private static Set<Integer> activeIds(Object context) throws Exception {
        Set<Integer> ids = new TreeSet<>();
        Class<?> nmClass = Class.forName("android.app.NotificationManager");
        Object active = nmClass.getMethod("getActiveNotifications").invoke(notificationManager(context));
        int length = java.lang.reflect.Array.getLength(active);
        for (int i = 0; i < length; i++) {
            Object sbn = java.lang.reflect.Array.get(active, i);
            Object value = sbn.getClass().getMethod("getId").invoke(sbn);
            if (value instanceof Integer) ids.add((Integer) value);
        }
        return ids;
    }

    private static String readText(File file) {
        try (FileInputStream in = new FileInputStream(file)) {
            byte[] data = new byte[(int) Math.min(file.length(), 4096)];
            int length = in.read(data);
            return length <= 0 ? "" : new String(data, 0, length, "UTF-8");
        } catch (Throwable ignored) {
            return "";
        }
    }

    private static int selfPid() {
        try {
            return Integer.parseInt(new File("/proc/self").getCanonicalFile().getName());
        } catch (Throwable ignored) {
            return (int) (System.currentTimeMillis() & 0x7fffffff);
        }
    }

    private static int lockPid(String token) {
        try {
            return Integer.parseInt(token.split("-", 2)[0]);
        } catch (Throwable ignored) {
            return -1;
        }
    }

    private static String acquireWatcherLock(File lock) throws Exception {
        if (lock.exists()) {
            int pid = lockPid(readText(lock).trim());
            if (pid > 0 && new File("/proc/" + pid).exists()) return null;
            lock.delete();
        }
        if (!lock.createNewFile()) return null;
        String token = selfPid() + "-" + System.nanoTime();
        try (FileOutputStream out = new FileOutputStream(lock)) {
            out.write(token.getBytes("UTF-8"));
        }
        return token;
    }

    private static void releaseWatcherLock(File lock, String token) {
        if (token != null && token.equals(readText(lock).trim())) lock.delete();
    }

    private static void writeActiveSnapshot(File snapshot, long sampledAt, Set<Integer> ids) {
        File tmp = new File(snapshot.getPath() + ".tmp-" + selfPid());
        try (FileOutputStream out = new FileOutputStream(tmp);
             OutputStreamWriter writer = new OutputStreamWriter(out, "UTF-8")) {
            writer.write("#" + sampledAt + "\n");
            for (Integer id : ids) writer.write(id + "\n");
        } catch (Throwable t) {
            tmp.delete();
            return;
        }
        if (!tmp.renameTo(snapshot)) {
            snapshot.delete();
            tmp.renameTo(snapshot);
        }
    }

    private static boolean ownerAlive(String owner) {
        if (owner == null || owner.isEmpty()) return true;
        try {
            return new File("/proc/" + Integer.parseInt(owner)).exists();
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static void watch(Object context, Map<String, String> options) throws Exception {
        String queueDir = option(options, "--queue-dir", DEFAULT_QUEUE_DIR);
        String owner = option(options, "--owner", "");
        long interval = 250;
        try {
            interval = Math.max(100, Math.min(2000, Long.parseLong(option(options, "--interval", "250"))));
        } catch (Throwable ignored) {
        }
        ensureDir(queueDir);
        File lock = new File(queueDir, ".watcher.lock");
        String token = acquireWatcherLock(lock);
        if (token == null) return;

        File snapshot = new File(queueDir, ".active-ids");
        Set<Integer> last = null;
        long lastWrite = 0;
        long lastOwnerCheck = 0;
        try {
            while (true) {
                long now = System.currentTimeMillis();
                if (now - lastOwnerCheck >= 1000) {
                    lastOwnerCheck = now;
                    if (!ownerAlive(owner)) break;
                }
                // Sample time is taken before the query. If a notification is
                // posted while the query is in progress, the snapshot is
                // conservatively older than that notification's queue entry.
                long sampledAt = System.currentTimeMillis();
                Set<Integer> ids;
                try {
                    ids = activeIds(context);
                } catch (Throwable ignored) {
                    Thread.sleep(interval);
                    continue;
                }
                if (!ids.equals(last) || sampledAt - lastWrite >= 1000) {
                    writeActiveSnapshot(snapshot, sampledAt, ids);
                    last = ids;
                    lastWrite = sampledAt;
                }
                Thread.sleep(interval);
            }
        } finally {
            releaseWatcherLock(lock, token);
        }
    }

    private static void post(Object context, Map<String, String> options) throws Exception {
        String title = option(options, "--title", "OpenCode");
        String content = option(options, "--content", "");
        String eventId = option(options, "--id", "opencode");
        String session = option(options, "--session", "");
        String instance = option(options, "--instance", "");
        String priority = option(options, "--priority", "default");
        boolean sound = options.containsKey("--sound") && !options.containsKey("--silent");
        String queueDir = option(options, "--queue-dir", DEFAULT_QUEUE_DIR);
        String dismissedDir = option(options, "--dismissed-dir", DEFAULT_DISMISSED_DIR);

        int id = notificationId(eventId);
        String marker = dismissedDir + "/" + id;
        ensureDir(dismissedDir);
        ensureDir(queueDir);

        // Two plugin instances can handle the same event. Only one helper may post it; the
        // lock also closes the race where both would write a queue entry after the user has
        // already tapped the first notification.
        File lock = new File(queueDir, id + ".lock");
        boolean locked = false;
        try {
            if (lock.exists()) {
                long age = System.currentTimeMillis() - lock.lastModified();
                if (age < 15000) {
                    System.out.println("locked " + id);
                    return;
                }
                lock.delete();
            }
            locked = lock.createNewFile();
            if (!locked) {
                System.out.println("locked " + id);
                return;
            }
            if (isActive(context, id)) {
                System.out.println("existing " + id);
                return;
            }
            // A new notification with this id starts a fresh tap cycle. Clear state left by
            // an older notification, including a swipe marker from a programmatic cancel.
            new File(queueDir, id + ".inactive").delete();
            new File(queueDir, id + ".navigated").delete();
            new File(dismissedDir, String.valueOf(id)).delete();

            createChannel(context, priority, sound);
            Object contentPi = contentPendingIntent(context, id);
            Object deletePi = deletePendingIntent(context, id, marker);
            Object notification = buildNotification(context, title, content, priority, sound, contentPi, deletePi);

            Class<?> nmClass = Class.forName("android.app.NotificationManager");
            nmClass.getMethod("notify", int.class, Class.forName("android.app.Notification"))
                    .invoke(notificationManager(context), id, notification);
            writeQueue(queueDir, id, session, eventId, instance);
            System.out.println("posted " + id);
        } finally {
            if (locked) lock.delete();
        }
    }

    private static Map<String, String> parse(String[] args) {
        Map<String, String> options = new HashMap<>();
        for (int i = 0; i < args.length; i++) {
            String arg = args[i];
            if (arg.startsWith("--")) {
                if (arg.equals("--sound") || arg.equals("--silent")) {
                    options.put(arg, "");
                } else if (i + 1 < args.length) {
                    options.put(arg, args[++i]);
                }
            }
        }
        return options;
    }

    private static void usage() {
        System.out.println("usage: TermuxNotify post|active|active-ids|watch|cancel|cancel-event|cancel-session|cancel-run|delete-channel ...");
    }

    public static void main(String[] args) {
        try {
            if (args.length == 0) {
                usage();
                return;
            }
            String command = args[0];
            Object context = setupContext();
            if ("post".equals(command)) {
                post(context, parse(java.util.Arrays.copyOfRange(args, 1, args.length)));
            } else if ("active".equals(command)) {
                if (args.length < 2) throw new IllegalArgumentException("active requires id");
                int id = Integer.parseInt(args[1]);
                System.out.println(isActive(context, id) ? "1" : "0");
            } else if ("active-ids".equals(command)) {
                for (Integer id : activeIds(context)) System.out.println(id);
            } else if ("watch".equals(command)) {
                watch(context, parse(java.util.Arrays.copyOfRange(args, 1, args.length)));
            } else if ("cancel".equals(command)) {
                if (args.length < 2) throw new IllegalArgumentException("cancel requires id");
                int id = Integer.parseInt(args[1]);
                cancelId(context, id);
                System.out.println("cancelled " + id);
            } else if ("cancel-event".equals(command)) {
                if (args.length < 2) throw new IllegalArgumentException("cancel-event requires id");
                int id = notificationId(args[1]);
                cancelEvent(context, id);
                System.out.println("cancelled " + id);
            } else if ("cancel-session".equals(command)) {
                if (args.length < 2) throw new IllegalArgumentException("cancel-session requires session id");
                for (String prefix : new String[]{"opencode-done-", "opencode-error-", "opencode-limit-"}) {
                    cancelEvent(context, notificationId(prefix + args[1]));
                }
                System.out.println("cancelled session " + args[1]);
            } else if ("cancel-run".equals(command)) {
                if (args.length < 2) throw new IllegalArgumentException("cancel-run requires session id");
                String session = args[1];
                String run = args.length > 2 ? args[2] : "";
                String[] prefixes = new String[]{"opencode-done-", "opencode-error-", "opencode-limit-"};
                if (!run.isEmpty()) {
                    for (String prefix : prefixes) {
                        cancelEvent(context, notificationId(prefix + session + "-" + run));
                    }
                }
                // Clean up notifications from older plugin versions that used stable ids.
                for (String prefix : prefixes) {
                    cancelEvent(context, notificationId(prefix + session));
                }
                System.out.println("cancelled run " + session + " " + run);
            } else if ("delete-channel".equals(command)) {
                if (args.length < 2) throw new IllegalArgumentException("delete-channel requires id");
                Class<?> nmClass = Class.forName("android.app.NotificationManager");
                nmClass.getMethod("deleteNotificationChannel", String.class)
                        .invoke(notificationManager(context), args[1]);
                System.out.println("deleted channel " + args[1]);
            } else {
                usage();
            }
        } catch (Throwable t) {
            t.printStackTrace(System.out);
        }
    }
}
