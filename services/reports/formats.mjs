import direct from "../../electron/directReportFormat.cjs";

// Each report type owns its wire format, validation, grouping and issue text.
// Never accept a client-supplied issue, grouping key or destination.
export const formats = new Map([
  ["/v1/direct", {
    ...direct,
    group(data) {
      const fields = [data.app, data.windows, data.result, data.usb, data.driver,
        data.form, data.channels, data.rate, data.bits, data.trials];
      if (data.effects) fields.push(Object.keys(data.effects).sort().map(key => [key, data.effects[key]]));
      return fields;
    }
  }]
]);
