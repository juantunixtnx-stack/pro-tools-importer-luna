# Pro Tools Importer for LUNA

![Icon](icon.png)

**Created by JUAN TUNIX**

A LUNA Add On that opens Pro Tools sessions (`.ptx`) without needing Pro Tools. The interface is in Spanish.

1. In LUNA, open **Add Ons** and launch **Pro Tools Importer**.
2. **Elegir carpeta…**: choose the session folder (the one with the `.ptx` and `Audio Files`) and allow LUNA to read it.
3. Pick **Sin plugins** (without plug-ins) or **Con plugins** (with plug-ins), then **Importar**.

**Imports:** tracks in order, clips in place, fades, tempo, markers, folders, volume, pan, mute, buses and sends.

**Does not import:** plug-in settings (plug-ins load with defaults, and only those LUNA has), MIDI notes and instruments, clip groups, automation, tempo changes, more than two channels per track. The original `.ptx` is never modified.

## Español

Complemento de LUNA que abre sesiones de Pro Tools (`.ptx`) sin necesitar Pro Tools. **Creado por JUAN TUNIX.**

1. En LUNA, abre **Add Ons** y lanza **Pro Tools Importer**.
2. **Elegir carpeta…**: selecciona la carpeta de la sesión (la que tiene el `.ptx` y `Audio Files`) y permite que LUNA la lea.
3. Elige **Sin plugins** o **Con plugins** y pulsa **Importar**.

**Importa:** pistas en orden, clips en su lugar, fades, tempo, marcadores, carpetas, volumen, paneo, mute, buses y envíos.

**No importa:** ajustes de plugins (se cargan de fábrica, y solo los que LUNA tiene), notas MIDI e instrumentos, grupos de clips, automatización, cambios de tempo ni más de dos canales por pista. El `.ptx` original nunca se modifica.

## Credits

Created by JUAN TUNIX. Built with the [LUNA Builder SDK](https://github.com/uaudio-labs/luna-builder-sdk) (`vendor/`, see its license there). The `.ptx` container format was first documented by the [ptformat](https://github.com/zamaudio/ptformat) project.

Independent project, not affiliated with or endorsed by Avid or Universal Audio. Pro Tools is a trademark of Avid Technology, Inc. LUNA is a trademark of Universal Audio, Inc.
