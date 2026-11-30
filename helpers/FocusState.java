import java.lang.reflect.*;

public final class FocusState {
    static Object service(String name) throws Exception {
        Class<?> sm = Class.forName("android.os.ServiceManager");
        return sm.getMethod("getService", String.class).invoke(null, name);
    }
    static Object asInterface(Class<?> iface, Object binder) throws Exception {
        Class<?> stub = Class.forName(iface.getName() + "$Stub");
        return stub.getMethod("asInterface", Class.forName("android.os.IBinder")).invoke(null, binder);
    }
    static Object field(Object obj, String name) {
        try { return obj.getClass().getField(name).get(obj); } catch (Throwable t) { return null; }
    }
    static boolean boolField(Object obj, String name) {
        try { return obj.getClass().getField(name).getBoolean(obj); } catch (Throwable t) { return false; }
    }
    static String componentMethod(Object component, String method) {
        if (component == null) return null;
        try { return (String) component.getClass().getMethod(method).invoke(component); } catch (Throwable t) { return null; }
    }
    public static void main(String[] args) {
        try {
            Object binder = service("activity_task");
            Object am = asInterface(Class.forName("android.app.IActivityTaskManager"), binder);
            Method getAppTasks = null;
            for (Method m : am.getClass().getMethods()) {
                if (m.getName().equals("getAppTasks") && m.getParameterTypes().length == 1 && m.getParameterTypes()[0] == String.class) {
                    getAppTasks = m;
                    break;
                }
            }
            if (getAppTasks == null) throw new NoSuchMethodException("getAppTasks(String)");
            Object list = getAppTasks.invoke(am, "com.termux");
            boolean focused = false, focusedVisible = false, focusedTopTermux = false;
            if (list instanceof Iterable) {
                Class<?> appTaskClass = Class.forName("android.app.ActivityManager$AppTask");
                Constructor<?> ctor = appTaskClass.getDeclaredConstructors()[0];
                ctor.setAccessible(true);
                Class<?> iface = ctor.getParameterTypes()[0];
                Method getTaskInfo = appTaskClass.getMethod("getTaskInfo");
                for (Object item : (Iterable<?>) list) {
                    Object recent = asInterface(iface, item);
                    Object appTask = ctor.newInstance(recent);
                    Object info = getTaskInfo.invoke(appTask);
                    boolean isFocused = boolField(info, "isFocused");
                    if (!isFocused) continue;
                    focused = true;
                    focusedVisible |= boolField(info, "isVisible");
                    Object top = field(info, "topActivity");
                    String pkg = componentMethod(top, "getPackageName");
                    String cls = componentMethod(top, "getClassName");
                    focusedTopTermux |= "com.termux".equals(pkg) && "com.termux.app.TermuxActivity".equals(cls);
                }
            }
            System.out.println((focused ? "1" : "0") + " " + (focusedVisible ? "1" : "0") + " " + (focusedTopTermux ? "1" : "0"));
        } catch (Throwable t) {
            t.printStackTrace();
            System.exit(2);
        }
    }
}
