-- Each line keeps the label of every tax rate it uses (JSON {rateId: "VAT 5%"}), written together with the line's
-- tax amounts when the draft is saved. Send freezes these, so the paper's Tax column always names the rate the
-- amounts were worked out at, even when the rate is edited between Save and Send.
-- NULL: a line saved before this column existed. Send checks such a line against today's rate (src/invoices/repo.ts
-- usedTaxLabels) and asks for the draft to be saved again when they disagree.
ALTER TABLE invoice_lines ADD COLUMN tax_labels TEXT;
