# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# If your project uses WebView with JS, uncomment the following
# and specify the fully qualified class name to the JavaScript interface
# class:
#-keepclassmembers class fqcn.of.javascript.interface.for.webview {
#   public *;
#}

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile

# JNI symbols for the platform bridge are derived from this class name, so R8
# must not rename or strip it in release builds.
-keep class com.huaxia.keel.KeelPlatform { *; }

# Rust reaches these classes by name through JNI (call_static_method), which
# R8 cannot see; WorkManager also instantiates the worker reflectively from
# the persisted class name.
-keep class com.huaxia.keel.KeelCache { public static *; }
-keep class com.huaxia.keel.KeelCacheWorker { *; }
-keep class com.huaxia.keel.KeelMedia { *; }
-keep class com.huaxia.keel.KeelScanner { *; }
# Rust calls KeelClipboardImage.writeImage by name through JNI; keep the class
# and every static member so release R8 cannot strip or rename it.
-keep class com.huaxia.keel.KeelClipboardImage { *; }
# Rust calls KeelPush statics by name through JNI; the service is instantiated
# by FCM from the manifest. Both must survive R8 in release builds.
-keep class com.huaxia.keel.KeelPush { *; }
-keep class com.huaxia.keel.KeelPushService { *; }

# ZXing core ships no consumer ProGuard rules. The decoder and the
# multi-code reader reach their tables through the library's own entry
# points, so keep the package rather than letting R8 prune it.
-keep class com.google.zxing.** { *; }
-dontwarn com.google.zxing.**

# WebView calls @JavascriptInterface members by name; R8 must not strip or
# rename the paste-menu bridge in release builds.
-keep class com.huaxia.keel.KeelPasteMenu {
    public *;
    @android.webkit.JavascriptInterface <methods>;
}

# The rustls-platform-verifier JVM component is only called from Rust through
# JNI, so R8 sees it as dead code. Upstream asks for this same keep rule.
-keep, includedescriptorclasses class org.rustls.platformverifier.** { *; }

# WorkManager's generated Room database (WorkDatabase_Impl) is instantiated
# reflectively by Room; release R8 stripped its no-arg constructor and startup
# crashed with NoSuchMethodException.
-keep class * extends androidx.room.RoomDatabase { <init>(); }
