import { expect, it } from "vitest";
import { androidUiCommand } from "../src/android-screen-policy.ts";

it.each([
	"am start -n com.android.settings/.Settings",
	"/system/bin/am start --display 0 -a android.settings.SETTINGS",
	"su -c 'am start -a android.settings.SETTINGS'",
	"adb shell am start -n com.android.deskclock/.DeskClock",
	"cmd activity start-activity -a android.intent.action.VIEW",
	"monkey -p com.android.settings 1",
	"input tap 100 200",
	"adb shell input -d 0 swipe 20 30 40 50",
	"echo ok; am start -n com.android.settings/.Settings",
	"screencap -p /sdcard/current.png",
])("blocks GUI commands that bypass the conversation display: %s", (command) => {
	expect(androidUiCommand(command)).toBe(true);
});

it.each(["id", "dumpsys activity activities", "pm list packages", "am force-stop com.example.test", "logcat -d", "./gradlew assembleDebug", "apt-get install openjdk-21-jdk", "git status"]) (
	"preserves system debugging and APK build commands: %s", (command) => expect(androidUiCommand(command)).toBe(false),
);
