package com.hussh.app

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.w3c.dom.Element

/**
 * Guards the Android launch splash and session-privacy shield against aspect-ratio
 * distortion ("squinching") on tall phones, foldables, tablets, and split-screen windows.
 */
class SplashScreenContractTest {
    private fun parse(path: String) =
        DocumentBuilderFactory.newInstance().apply { isNamespaceAware = true }
            .newDocumentBuilder().parse(File(path))

    @Test fun launchThemeUsesAspectSafeSplashScreenAttributes() {
        val doc = parse("src/main/res/values/styles.xml")
        val styles = doc.getElementsByTagName("style")
        val launchStyle = (0 until styles.length)
            .map { styles.item(it) as Element }
            .single { it.getAttribute("name") == "AppTheme.NoActionBarLaunch" }

        assertEquals("Theme.SplashScreen", launchStyle.getAttribute("parent"))
        val items = launchStyle.getElementsByTagName("item")
        val map = (0 until items.length)
            .map { items.item(it) as Element }
            .associate { it.getAttribute("name") to it.textContent.trim() }

        assertEquals("@color/splash_background", map["windowSplashScreenBackground"])
        assertEquals("@drawable/splash_screen_icon", map["windowSplashScreenAnimatedIcon"])
        assertEquals("@style/AppTheme.NoActionBar", map["postSplashScreenTheme"])
        assertEquals("@drawable/launch_splash", map["android:windowBackground"])
        // Negative control: raw raster PNG as android:background stretches FIT_XY and squinches the mark.
        assertFalse(
            "AppTheme.NoActionBarLaunch must never set android:background to a raw raster drawable",
            map.containsKey("android:background"),
        )
    }

    @Test fun launchSplashDrawableCentersMarkWithoutFillStretch() {
        val xml = File("src/main/res/drawable/launch_splash.xml").readText()
        assertTrue(xml.contains("<layer-list"))
        assertTrue(xml.contains("@color/splash_background"))
        assertTrue(xml.contains("android:gravity=\"center\""))
        assertTrue(xml.contains("android:width=\"96dp\"") && xml.contains("android:drawable=\"@drawable/splash_mark\""))
        assertFalse("launch_splash.xml must not use gravity=\"fill\"", xml.contains("gravity=\"fill\""))

        val iconXml = File("src/main/res/drawable/splash_screen_icon.xml").readText()
        assertTrue(iconXml.contains("android:width=\"288dp\""))
        assertTrue(iconXml.contains("android:height=\"288dp\""))
        assertTrue(iconXml.contains("android:drawable=\"@drawable/splash_mark\""))
    }

    @Test fun mainActivityInstallsSplashScreenAndUsesAspectSafePrivacyShield() {
        val src = File("src/main/java/com/hussh/app/MainActivity.kt").readText()
        assertTrue(src.contains("installSplashScreen()"))
        assertTrue(src.contains("setBackgroundResource(R.drawable.launch_splash)"))
        assertFalse(
            "MainActivity privacy overlay must not stretch raw R.drawable.splash",
            src.contains("setBackgroundResource(R.drawable.splash)"),
        )
    }
}
