// Images attached to an AskUserQuestion answer: the tags that tie an answer to
// its images, and the message that carries them to the CLI.

const {
  MAX_QUESTION_IMAGES, tagAnswer, readTaggedAnswer, questionImagesText, parseQuestionImagesText, usableImages,
} = require('../../src/shared/question-images');

describe('answers and their images', () => {
  it('numbers the images across the card, and reads them back', () => {
    expect(tagAnswer('like this', 0, 2)).toBe('like this [Image 1] [Image 2]');
    expect(tagAnswer('', 2, 1)).toBe('[Image 3]');
    const images = ['a', 'b', 'c'];
    expect(readTaggedAnswer('like this [Image 1] [Image 2]', images)).toEqual({ text: 'like this', images: ['a', 'b'] });
    expect(readTaggedAnswer('[Image 3]', images)).toEqual({ text: '', images: ['c'] });
  });

  it('leaves an answer whole when its images are not there', () => {
    const whole = (answer, images) => expect(readTaggedAnswer(answer, images)).toEqual({ text: answer, images: [] });
    whole('like this [Image 1]', []);
    whole('like this [Image 1]', undefined);
    whole('like this [Image 4]', ['a']);
    whole('[Image 1] is the good one', ['a']);
  });
});

describe('the message that carries them', () => {
  it('names the tool call, and nothing else reads as one', () => {
    const text = questionImagesText('toolu_01Ab', 2);
    expect(parseQuestionImagesText(text)).toEqual({ toolUseId: 'toolu_01Ab', count: 2 });
    expect(parseQuestionImagesText(`${text}\nand more`)).toBeNull();
    expect(parseQuestionImagesText(`Look: ${text}`)).toBeNull();
    expect(parseQuestionImagesText('hello')).toBeNull();
    expect(parseQuestionImagesText(undefined)).toBeNull();
  });
});

describe('what main accepts from the renderer', () => {
  it('keeps only images the API takes, up to the cap', () => {
    const ok = { base64: 'QUJD', mediaType: 'image/png' };
    expect(usableImages([ok, { base64: '', mediaType: 'image/png' }, { base64: 'QQ', mediaType: 'image/svg+xml' }, null, { ...ok, name: 'x' }]))
      .toEqual([ok, ok]);
    expect(usableImages(Array(MAX_QUESTION_IMAGES + 4).fill(ok))).toHaveLength(MAX_QUESTION_IMAGES);
    expect(usableImages('nope')).toEqual([]);
  });
});
