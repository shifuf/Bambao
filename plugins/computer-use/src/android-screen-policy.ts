export const ANDROID_SCREEN_REQUIRED = "Phone app launches and GUI input must use phone_apps and phone_display on the independent virtual screen. Main-screen operation is disabled.";

/** Catch direct Android UI commands, including commands nested in adb or su shell invocations. */
export function androidUiCommand(command: string): boolean {
	return /(?:^|[\s;'"`|&()])(?:\/[^\s;'"`|&()]+\/)?(?:am\s+start(?:-activity)?|cmd\s+activity\s+start(?:-activity)?|monkey|input|screencap|screenrecord)(?=\s|$)/i.test(command);
}
