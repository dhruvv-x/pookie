import { useMemo } from 'react';
import { View } from 'react-native';
import qrcode from 'qrcode-generator';

/** Draws a QR code on the device (pure JavaScript, nothing leaves the phone). Always black on white so scanners read it. */
export function QrCode({ value, size = 220 }: { value: string; size?: number }) {
  const rows = useMemo(() => {
    const qr = qrcode(0, 'M');
    qr.addData(value);
    qr.make();
    const n = qr.getModuleCount();
    const out: boolean[][] = [];
    for (let r = 0; r < n; r++) {
      const row: boolean[] = [];
      for (let c = 0; c < n; c++) row.push(qr.isDark(r, c));
      out.push(row);
    }
    return out;
  }, [value]);

  const quiet = 2; // modules of white border
  const total = rows.length + quiet * 2;
  const cell = Math.floor(size / total);
  const px = cell * total;

  return (
    <View
      accessibilityLabel="Safety number QR code"
      style={{ width: px, height: px, backgroundColor: '#FFFFFF', padding: cell * quiet }}
    >
      {rows.map((row, r) => (
        <View key={r} style={{ flexDirection: 'row', height: cell }}>
          {row.map((dark, c) => (
            <View key={c} style={{ width: cell, height: cell, backgroundColor: dark ? '#000000' : '#FFFFFF' }} />
          ))}
        </View>
      ))}
    </View>
  );
}
